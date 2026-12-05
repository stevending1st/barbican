/** 能力模块库契约（PRD 4.3，方案 A 已由 spike 验证）：沙箱唯一能力面为 @barbican/cap。 */

/** 白名单能力模块名（FR-104 唯一放行的 import 源）。 */
export const CAP_MODULE = '@barbican/cap';

/** 数据库行（better-sqlite3 行对象）。 */
export type DbRow = Record<string, unknown>;

/** guest 侧能力接口：@barbican/cap 唯一导出 db，仅暴露 query。 */
export interface DbCapability {
  query(sql: string, params?: unknown[]): Promise<DbRow[]>;
}

/** 宿主侧桥接函数（经 env.dbQuery 注入、同步返回；FR-302：宿主校验 → 只读执行 → 限长回传）。 */
export type HostDbQuery = (sql: string, params?: unknown[] | null) => DbRow[];