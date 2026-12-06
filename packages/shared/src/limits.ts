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
  /** A3 单任务查询次数上限：单次限制挡不住「循环小批量搬运」，必须按任务累计约束。
   *  32 次留给方案矩阵（6 方案 × 2 次查询 = 12）足够余量，同时把搬运上限压到 32 × 500 行。 */
  maxQueriesPerTask: 32,
  /** A3 单任务累计返回行数上限：先于次数上限生效（500 行/次时第 11 次即触发）。 */
  maxTotalRowsPerTask: 5_000,
  /** A3 单任务累计返回体积上限：防宽表小行数绕过（100KB/次时第 21 次触发）。 */
  maxTotalBytesPerTask: 2 * 1024 * 1024,
  /** FR-401 前端轮询间隔 */
  pollIntervalMs: 500,
  /** FR-401 前端最长等待 */
  pollMaxWaitMs: 15_000,
  /** B1 调用入参序列化体积上限：入参与代码同走摆渡通道并同样被签名，
   *  上限按「参数不该比代码更大」设定——超过多半是把数据塞进了参数。 */
  maxCallParamsBytes: 8 * 1024,
} as const;