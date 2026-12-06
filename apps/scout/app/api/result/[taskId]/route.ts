/** 结果轮询端点（FR-306 反向通道 + FR-401 轮询契约）：GET /api/result/{taskId}。
 *  已完成 → { found: true, outcome, caveats }（TaskSuccess/TaskFailure 原样，已脱敏为设计内行为）；
 *  caveats 来自这一轮的算法规格（FR-603：边界声明必须随结果返回，不得省略）；
 *  未完成 → { found: false }（前端继续轮询，避免错误码噪音）；
 *  taskId 严格校验 UUID v4 形态（防路径穿越）；每次请求搭车清理过期结果（FR-306）。 */
import { readOutcome, sweepOldResults } from '@/lib/result-store';
import { getRecord, recordOutcome } from '@/lib/session-store';

const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(_req: Request, ctx: { params: Promise<{ taskId: string }> }): Promise<Response> {
  const { taskId } = await ctx.params; // Next 15 请求 API：params 为 Promise
  sweepOldResults(); // FR-306 定期清理（mtime 搭车，免额外定时器）
  if (!TASK_ID_RE.test(taskId)) {
    return Response.json({ ok: false, reason: '非法 taskId' }, { status: 400 });
  }
  const outcome = readOutcome(taskId);
  if (!outcome) return Response.json({ found: false });
  recordOutcome(taskId, outcome); // 幂等回填：仅 pending 更新，重复轮询不会覆盖
  // 边界声明与结果同路返回：调用方拿到的不能只有数字，还要有「这些数字不能用来做什么」。
  // 已注册制品的 caveats 由域 3 随结果带回（注册表是它的源头）；一次性分析从本轮算法规格取。
  const caveats = (outcome.ok && outcome.caveats?.length ? outcome.caveats : getRecord(taskId)?.spec?.caveats) ?? [];
  return Response.json({ found: true, outcome, caveats });
}

export async function HEAD(): Promise<Response> {
  return new Response(null, { status: 405 });
}
