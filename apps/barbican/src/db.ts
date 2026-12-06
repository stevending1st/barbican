/** 宿主侧 DB 能力桥（FR-302 / FR-304）：只读连接 + SQL 校验 + 行数/体积限制。
 *  注意：宿主异常穿越沙箱边界后 name/message 可能丢失（handleEvalError 会兜底为
 *  UnknownError/'An unknown error occurred.'），故本模块在宿主侧记录最近一次失败的
 *  错误码与消息，供 sandbox.ts 经 takeLastError() 取用，不依赖字符串匹配。 */
import Database from 'better-sqlite3';
import { LIMITS, type HostDbQuery, type DbRow } from '@barbican/shared';

/** DB 侧失败的错误码（与 sandbox.ts 的跨模块契约；对应 shared ERROR_CODES 子集）。 */
export type DbErrorCode = 'RESULT_SET_LIMIT' | 'OUTPUT_SIZE_LIMIT' | 'SANDBOX_ERROR';

/** 稳定的失败消息（宿主侧记录用；演示与排障可见，勿随意改动语义）。 */
export const DB_MSG = {
  sqlNotString: 'sql 必须为字符串',
  paramsNotArray: 'params 必须为数组',
  notSelect: '仅允许 SELECT/WITH 查询',
  multiStatement: '仅允许单条语句',
  rowLimit: `结果集超过 ${LIMITS.maxResultRows} 行`,
  sizeLimit: '出口数据超限',
  execFailed: 'SQL 执行失败',
} as const;

export interface DbFailure {
  code: DbErrorCode;
  message: string;
}

export interface DbBridge {
  /** 注入沙箱 env 的函数（同步返回，契合 HostDbQuery 签名；better-sqlite3 天然同步）。 */
  query: HostDbQuery;
  /** 取回并清空最近一次查询失败记录（任务串行处理、无并发；sandbox.ts 在任务失败时调用）。 */
  takeLastError(): DbFailure | null;
  close(): void;
}

export function createDbBridge(dbPath: string): DbBridge {
  const db = new Database(dbPath, { readonly: true });
  let lastError: DbFailure | null = null;

  const query: HostDbQuery = (sql, params) => {
    lastError = null;
    const fail = (code: DbErrorCode, message: string): never => {
      lastError = { code, message };
      throw new Error(message);
    };

    // guest 侧不可信：先校验参数形态（系统边界）。
    if (typeof sql !== 'string') fail('SANDBOX_ERROR', DB_MSG.sqlNotString);
    if (params != null && !Array.isArray(params)) fail('SANDBOX_ERROR', DB_MSG.paramsNotArray);

    // FR-302：必须以 SELECT/WITH 开头，且仅允许单条语句（拒绝 ; 分隔的多语句；容忍末尾分号）。
    const trimmed = sql.trim().replace(/;\s*$/, '');
    if (!/^\s*(select|with)\b/i.test(trimmed)) fail('SANDBOX_ERROR', DB_MSG.notSelect);
    if (trimmed.includes(';')) fail('SANDBOX_ERROR', DB_MSG.multiStatement);

    // 只读连接是第二道闸（FR-302）；better-sqlite3 的绑定参数类型不建模 guest 传来的
    // JSON 形态值，此处仅做类型收窄，运行时校验与只读模式才是闸门。
    const stmt = db.prepare(trimmed);
    // 注意：必须以 stmt 方法形态调用（保留 receiver）——better-sqlite3 原生方法带
    // this 检查，抽成独立函数调用会抛 Illegal invocation（E2E 实测）。类型收窄仅改签名。
    type BoundStmt = { all(...bindParameters: unknown[]): DbRow[] };
    let rows: DbRow[] = [];
    try {
      // 可观测性补强：墙钟兜底无法打断同步宿主调用，至少在慢查询返回后留下告警（FR-303 已知边界）。
      const t0 = Date.now();
      rows = (stmt as unknown as BoundStmt).all(...((params ?? []) as unknown[]));
      const elapsed = Date.now() - t0;
      if (elapsed >= LIMITS.execTimeoutMs / 5) {
        console.warn(`[瓮城] 慢查询告警: ${elapsed}ms`);
      }
    } catch (err) {
      fail('SANDBOX_ERROR', `${DB_MSG.execFailed}: ${err instanceof Error ? err.message : String(err)}`);
    }

    // FR-304：行数上限。
    if (rows.length > LIMITS.maxResultRows) fail('RESULT_SET_LIMIT', DB_MSG.rowLimit);

    // FR-304：序列化体积上限（按 UTF-8 字节计）。
    if (Buffer.byteLength(JSON.stringify(rows), 'utf8') > LIMITS.maxResultBytes) {
      fail('OUTPUT_SIZE_LIMIT', DB_MSG.sizeLimit);
    }

    return rows;
  };

  return {
    query,
    takeLastError: () => {
      const err = lastError;
      lastError = null;
      return err;
    },
    close: () => db.close(),
  };
}
