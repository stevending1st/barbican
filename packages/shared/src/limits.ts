/** PRD 硬限制，三域引用的单一事实来源（对应 FR-202 / FR-203 / FR-303 / FR-304 / FR-401）。 */
export const LIMITS = {
  /** FR-202 物理断连模拟延迟 */
  ferryDelayMs: 800,
  /** FR-203 投递体积上限 */
  maxTaskBytes: 64 * 1024,
  /** FR-303 执行超时熔断 */
  execTimeoutMs: 5_000,
  /** FR-304 单次查询行数上限 */
  maxResultRows: 500,
  /** FR-304 出口序列化体积上限 */
  maxResultBytes: 256 * 1024,
  /** FR-401 前端轮询间隔 */
  pollIntervalMs: 500,
  /** FR-401 前端最长等待 */
  pollMaxWaitMs: 15_000,
} as const;