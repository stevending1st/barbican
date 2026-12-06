/** QuickJS-WASM 沙箱 runner（FR-301 / FR-303）：Wasm 进程级复用、每任务新建 context、超时熔断。
 *  能力接法为方案 A（spike 已验证）：nodeModules 注入 @barbican/cap 薄包装 → 转发 env.dbQuery。 */
import qjsWasmfile from '@jitl/quickjs-ng-wasmfile-release-sync';
import { loadQuickJs, type LoadQuickJsOptions } from '@sebastianwessel/quickjs';
import { CAP_MODULE, ERROR_CODES, LIMITS, type DbRow, type ErrorCode } from '@barbican/shared';
import type { DbBridge } from './db.js';

// 上游打包缺陷（spike 实测）：wasmfile 包未声明 type:module，exports.types 指向 CJS 形态
// 的 d.ts；运行时走 .mjs 真 ESM，default export 即 variant 本身，故仅在此做类型层矫正。
const variant = qjsWasmfile as unknown as LoadQuickJsOptions;

/** 白名单能力模块源码（能力模块库唯一成员；宿主面 env 仅 dbQuery 与 params）。
 *  以源码字符串经 nodeModules 内联挂载（NestedDirectoryJSON），无需落盘目录。
 *  params 放在能力模块而非「调用 default 导出」：宿主拿到的 result.data 是序列化后的值，
 *  无法回调 guest 内函数；把入参作为输入注入，是唯一不经宿主→guest 反向调用的通路。 */
const CAP_MODULE_SOURCE = `
export const db = {
  query: (sql, bind) => env.dbQuery(sql, bind),
};
export const params = env.params;
`;

/** 内存/栈限制（FR-301 未指定数值；此为本项目工作负载的合理值，压测后可调）。 */
const MEMORY_LIMIT_BYTES = 16 * 1024 * 1024;
const MAX_STACK_SIZE_BYTES = 1024 * 1024;

/** 墙钟兜底宽限：executionTimeout 熔断 + 库超时后清理窗口（≤1s）之外再留余量。
 *  已知局限：better-sqlite3 为同步调用，卡在宿主慢查询时事件循环被阻塞，本兜底只能在
 *  宿主返回后触发；真正的异步打断需 worker 线程（roadmap）。演示库仅千行级，不触及此场景。 */
const WALL_CLOCK_MARGIN_MS = 2_000;

export type TaskRunOutcome =
  | {
      ok: true;
      rows: DbRow[];
      /** A1：结果列名 → 原始列名（还原 alias）。 */
      columnOrigins: Record<string, string>;
      /** A1：敏感列出现过的原值（识别 guest 在 JS 层改名后的列）。 */
      sensitiveValues: string[];
    }
  | { ok: false; code: ErrorCode; message: string };

export interface SandboxRunner {
  /** 启动预热：先跑一个最小任务，完成 WASM/context 冷启动（PRD 6.1）。 */
  warmUp(): Promise<void>;
  /** 新 context 执行一个任务源码；单任务失败不影响进程存活（PRD 非功能需求）。
   *  params 为调用入参（B1）：guest 经 `import { params } from '@barbican/cap'` 读取，
   *  缺省为空对象——零参数任务（一次性分析）与带参服务调用共用同一条执行路径。 */
  runTask(code: string, params?: Record<string, unknown>): Promise<TaskRunOutcome>;
}

export async function createSandboxRunner(db: DbBridge): Promise<SandboxRunner> {
  // Wasm 模块进程级复用：只 load 一次；runSandboxed 每次调用新建 QuickJS context
  // （spike TEST D 实测跨任务状态零泄漏）。
  const { runSandboxed } = await loadQuickJs(variant);

  const sandboxOptions = (params: Record<string, unknown>) => ({
    allowFetch: false, // FR-301：网络真闸死（spike 实测 fetch 调用即抛）
    allowFs: false, // FR-301：无 fs 能力
    env: { dbQuery: db.query, params }, // FR-301：宿主面仅能力桥接与入参
    // FR-302：仅挂载白名单能力模块，其余模块一律不挂载。
    nodeModules: { [CAP_MODULE]: { 'index.js': CAP_MODULE_SOURCE } },
    executionTimeout: LIMITS.execTimeoutMs, // FR-303：5000ms 熔断
    memoryLimit: MEMORY_LIMIT_BYTES,
    maxStackSize: MAX_STACK_SIZE_BYTES,
    // 不设 dangerousSync（FR-301 明确禁用）；console 等其余选项保持默认。
  });

  const execute = async (code: string, params: Record<string, unknown> = {}): Promise<TaskRunOutcome> => {
    // 任务开始即重置宿主侧状态：错误槽、A3 取数预算、A1 列来源。
    // 串行执行下这是唯一的安全复位点；漏掉会让上一任务的预算/别名映射污染下一任务。
    db.resetTaskState();

    // FR-303 墙钟兜底：防 runSandboxed 在极端情形下永不 settle。
    let wallClockTimer: ReturnType<typeof setTimeout> | undefined;
    const wallClock = new Promise<never>((_resolve, reject) => {
      wallClockTimer = setTimeout(() => reject(new Error('WALL_CLOCK')), LIMITS.execTimeoutMs + WALL_CLOCK_MARGIN_MS);
    });
    wallClock.catch(() => undefined); // 竞速由本侧获胜时避免 unhandled rejection

    try {
      const result = await Promise.race([
        runSandboxed(async ({ evalCode }) => evalCode(code), sandboxOptions(params)),
        wallClock,
      ]);

      if (result.ok) {
        // 成功路径亦清空：guest 可能 catch 掉 db.query 失败后仍正常返回，错误槽位不应跨任务存活。
        db.takeLastError();
        // 任务代码约定（FR-103）：export default 结果数组；边界校验形态。
        if (!Array.isArray(result.data)) {
          return { ok: false, code: ERROR_CODES.SANDBOX_ERROR, message: '任务未返回结果数组（export default 须为 rows 数组）' };
        }
        // A1：把「结果列名 → 原始列名」与敏感列原值带出沙箱，出口层据此还原 alias、
        // 并识别 guest 在 JS 层改名后的列。两者都只在本进程内传递，不进入结果、不回传外网。
        return {
          ok: true,
          rows: result.data as DbRow[],
          columnOrigins: db.takeColumnOrigins(),
          sensitiveValues: db.takeSensitiveValues(),
        };
      }

      // 失败路径一：宿主侧已记录的 DB 错误（guest 异常穿越边界可能丢失 name/message，
      // 故优先取宿主记录，错误码精确）。
      const dbError = db.takeLastError();
      if (dbError) return { ok: false, code: dbError.code, message: dbError.message };

      // 失败路径二：库侧 setTimeout 熔断（createEvalCodeFunction 实现：error.name === 'ExecutionTimeout'）。
      if (result.error.name === 'ExecutionTimeout') {
        return { ok: false, code: ERROR_CODES.EXEC_TIMEOUT, message: `执行超时（超过 ${LIMITS.execTimeoutMs}ms）` };
      }

      // 失败路径三：guest 侧 JS/模块加载错误（如非白名单 import、语法错误）。
      return { ok: false, code: ERROR_CODES.SANDBOX_ERROR, message: result.error.message || result.error.name };
    } catch (err) {
      // 墙钟兜底触发，或 runSandboxed 自身抛出（宿主侧异常）。
      if (err instanceof Error && err.message === 'WALL_CLOCK') {
        return { ok: false, code: ERROR_CODES.EXEC_TIMEOUT, message: `执行超时（墙钟兜底，超过 ${LIMITS.execTimeoutMs + WALL_CLOCK_MARGIN_MS}ms）` };
      }
      return { ok: false, code: ERROR_CODES.SANDBOX_ERROR, message: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(wallClockTimer);
    }
  };

  return {
    warmUp: async () => {
      await execute('export default []');
    },
    runTask: execute,
  };
}
