/** 宿主侧 DB 能力桥（FR-302 / FR-304 + A1~A3 防泄露补强）：只读连接 + SQL 校验 + 行数/体积限制。
 *  注意：宿主异常穿越沙箱边界后 name/message 可能丢失（handleEvalError 会兜底为
 *  UnknownError/'An unknown error occurred.'），故本模块在宿主侧记录最近一次失败的
 *  错误码与消息，供 sandbox.ts 经 takeLastError() 取用，不依赖字符串匹配。
 *
 *  A 组三项的处理位置都在这里，因为它们都发生在「SQL 出沙箱之后、结果回沙箱之前」：
 *  - A1 列来源：`stmt.columns()` 能给出 alias 前的原始列名，供出口层还原敏感度判定；
 *  - A2 变形：对敏感列使用 substr/hex/|| 等会让出口正则认不出值，必须在执行前拒绝；
 *  - A3 预算：单次上限挡不住循环搬运，按任务累计次数/行数/体积，超限即封禁后续查询。
 */
import Database from 'better-sqlite3';
import { LIMITS, type HostDbQuery, type DbRow } from '@barbican/shared';
import { isSensitiveColumn } from './privacy.js';

/** DB 侧失败的错误码（与 sandbox.ts 的跨模块契约；对应 shared ERROR_CODES 子集）。 */
export type DbErrorCode =
  | 'RESULT_SET_LIMIT'
  | 'OUTPUT_SIZE_LIMIT'
  | 'UNSAFE_QUERY'
  | 'QUERY_BUDGET_EXCEEDED'
  | 'SANDBOX_ERROR';

/** 稳定的失败消息（宿主侧记录用；演示与排障可见，勿随意改动语义）。 */
export const DB_MSG = {
  sqlNotString: 'sql 必须为字符串',
  paramsNotArray: 'params 必须为数组',
  notSelect: '仅允许 SELECT/WITH 查询',
  multiStatement: '仅允许单条语句',
  rowLimit: `结果集超过 ${LIMITS.maxResultRows} 行`,
  sizeLimit: '出口数据超限',
  execFailed: 'SQL 执行失败',
  unsafeQuery: '查询包含可能绕过脱敏的表达式',
  budgetSticky: '本次执行已因超出取数预算终止，不再接受新的查询',
  budgetQueries: `单次执行查询次数超过 ${LIMITS.maxQueriesPerTask} 次`,
  budgetRows: `单次执行累计返回超过 ${LIMITS.maxTotalRowsPerTask} 行`,
  budgetBytes: `单次执行累计返回超过 ${LIMITS.maxTotalBytesPerTask} 字节`,
} as const;

/** A2：会把敏感值改写成脱敏正则识别不出的形态的函数（A2）。
 *  这些函数本身不危险，危险的是它们作用在敏感列上：`substr(phone,1,3)` 截出的前三位
 *  不再匹配 11 位手机号正则，`hex(id_card)` 更是彻底跳出正则视野。 */
const DEFORM_FUNCTIONS = [
  'substr',
  'substring',
  'hex',
  'quote',
  'char',
  'unicode',
  'printf',
  'format',
  'replace',
  'upper',
  'lower',
  'trim',
  'ltrim',
  'rtrim',
  'cast',
] as const;

/** 剥离字符串字面量：`replace(x, 'phone', 'y')` 里的 'phone' 是数据不是列名。 */
function stripStringLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "''");
}

/** 括号配对（含嵌套）：返回匹配的 ')' 索引，找不到返回 -1。 */
function matchParen(sql: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < sql.length; i += 1) {
    if (sql[i] === '(') depth += 1;
    else if (sql[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** A2：找出「变形函数 / 字符串拼接」作用在敏感列上的第一处，返回可读描述（否则 null）。
 *  判定依据是列名模式（privacy.isSensitiveColumn），不依赖具体表结构——换库不需要改规则。 */
export function findSensitiveDeformation(sql: string): string | null {
  const bare = stripStringLiterals(sql);
  const re = new RegExp(`\\b(${DEFORM_FUNCTIONS.join('|')})\\s*\\(`, 'gi');
  for (let m = re.exec(bare); m; m = re.exec(bare)) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(bare, open);
    if (close < 0) continue;
    for (const tok of bare.slice(open + 1, close).match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
      if (isSensitiveColumn(tok)) return `${m[1].toLowerCase()}(${tok})`;
    }
  }
  // 字符串拼接：`name || city` 会把两列拼成正则认不出的新值，等价于一次变形。
  if (bare.includes('||')) {
    for (const tok of bare.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
      if (isSensitiveColumn(tok)) return `|| ${tok}`;
    }
  }
  return null;
}

export interface DbFailure {
  code: DbErrorCode;
  message: string;
}

export interface DbBridge {
  /** 注入沙箱 env 的函数（同步返回，契合 HostDbQuery 签名；better-sqlite3 天然同步）。 */
  query: HostDbQuery;
  /** 取回并清空最近一次查询失败记录（任务串行处理、无并发；sandbox.ts 在任务失败时调用）。 */
  takeLastError(): DbFailure | null;
  /** 取走本任务累积的「结果列名 → 原始列名」映射（A1：供出口层还原 alias）。取走即清空。 */
  takeColumnOrigins(): Record<string, string>;
  /** 取走本任务出现过的敏感列**原值**（A1 值级污点）。guest 可以在 JS 里把敏感列改名/重排，
   *  列名映射就失效了；值不会变，所以值命中同样视为敏感。仅存于本进程内存，不落盘、不回传。 */
  takeSensitiveValues(): string[];
  /** 任务开始：清空错误槽、预算计数、列来源与值污点，避免跨任务残留。 */
  resetTaskState(): void;
  close(): void;
}

/** A3 任务级预算。exceeded 是粘性的：guest 可以 try/catch 掉一次预算错误继续跑，
 *  若不封禁，循环搬运只是多包一层 try 就能绕过。 */
interface Budget {
  queries: number;
  rows: number;
  bytes: number;
  exceeded: boolean;
}

export function createDbBridge(dbPath: string): DbBridge {
  const db = new Database(dbPath, { readonly: true });
  let lastError: DbFailure | null = null;
  let budget: Budget = { queries: 0, rows: 0, bytes: 0, exceeded: false };
  const columnOrigins = new Map<string, string>();
  /** A1 值级污点：敏感列出现过的原值。上限防 guest 用宽表把内存撑爆。 */
  const sensitiveValues = new Set<string>();
  const MAX_TRACKED_VALUES = 2_000;

  const query: HostDbQuery = (sql, params) => {
    lastError = null;
    const fail = (code: DbErrorCode, message: string): never => {
      lastError = { code, message };
      if (code === 'QUERY_BUDGET_EXCEEDED') budget.exceeded = true;
      throw new Error(message);
    };

    // A3：先判粘性封禁，再计次数。已超预算的任务不允许任何后续查询。
    if (budget.exceeded) fail('QUERY_BUDGET_EXCEEDED', DB_MSG.budgetSticky);
    budget.queries += 1;
    if (budget.queries > LIMITS.maxQueriesPerTask) fail('QUERY_BUDGET_EXCEEDED', DB_MSG.budgetQueries);

    // guest 侧不可信：先校验参数形态（系统边界）。
    if (typeof sql !== 'string') fail('SANDBOX_ERROR', DB_MSG.sqlNotString);
    if (params != null && !Array.isArray(params)) fail('SANDBOX_ERROR', DB_MSG.paramsNotArray);

    // FR-302：必须以 SELECT/WITH 开头，且仅允许单条语句（拒绝 ; 分隔的多语句；容忍末尾分号）。
    const trimmed = sql.trim().replace(/;\s*$/, '');
    if (!/^\s*(select|with)\b/i.test(trimmed)) fail('SANDBOX_ERROR', DB_MSG.notSelect);
    if (trimmed.includes(';')) fail('SANDBOX_ERROR', DB_MSG.multiStatement);

    // A2：敏感列不得进入变形函数或字符串拼接——执行前拒绝，而不是等出口正则失配。
    const deformation = findSensitiveDeformation(trimmed);
    if (deformation) fail('UNSAFE_QUERY', `${DB_MSG.unsafeQuery}: ${deformation}`);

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
    const singleBytes = Buffer.byteLength(JSON.stringify(rows), 'utf8');
    if (singleBytes > LIMITS.maxResultBytes) fail('OUTPUT_SIZE_LIMIT', DB_MSG.sizeLimit);

    // A3：累计预算（行数先于体积生效；两者都按 serialize 后的真实体量算）。
    budget.rows += rows.length;
    budget.bytes += singleBytes;
    if (budget.rows > LIMITS.maxTotalRowsPerTask) fail('QUERY_BUDGET_EXCEEDED', DB_MSG.budgetRows);
    if (budget.bytes > LIMITS.maxTotalBytesPerTask) fail('QUERY_BUDGET_EXCEEDED', DB_MSG.budgetBytes);

    // A1：记录 alias → 原始列名。同一别名只认第一次（冲突时偏保守，宁可多脱敏）。
    // 同时记录敏感列原值，用于识别 guest 在 JS 层改名后的结果列（列名可改，值改不掉）。
    try {
      const cols = stmt.columns() as { name?: string; column?: string | null }[];
      for (const col of cols) {
        if (col?.name && col.column && !columnOrigins.has(col.name)) {
          columnOrigins.set(col.name, col.column);
        }
      }
      for (const col of cols) {
        if (!col?.name || !col.column || !isSensitiveColumn(col.column)) continue;
        for (const row of rows) {
          if (sensitiveValues.size >= MAX_TRACKED_VALUES) break;
          const v = row[col.name];
          if (typeof v === 'string' && v.length > 0) sensitiveValues.add(v);
        }
      }
    } catch {
      /* columns() 不可用则降级为「按结果列名判定」，A2 仍挡住变形路径 */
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
    takeColumnOrigins: () => {
      const out: Record<string, string> = {};
      for (const [k, v] of columnOrigins) out[k] = v;
      columnOrigins.clear();
      return out;
    },
    takeSensitiveValues: () => {
      const out = [...sensitiveValues];
      sensitiveValues.clear();
      return out;
    },
    resetTaskState: () => {
      lastError = null;
      budget = { queries: 0, rows: 0, bytes: 0, exceeded: false };
      columnOrigins.clear();
      sensitiveValues.clear();
    },
    close: () => db.close(),
  };
}
