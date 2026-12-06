/** 结果轮询端点（FR-306 反向通道 + FR-401 轮询契约）：GET /api/result/{taskId}。
 *  已完成 → { found: true, outcome }（TaskSuccess/TaskFailure 原样，已脱敏为设计内行为）；
 *  未完成 → { found: false }（前端继续轮询，避免错误码噪音）；
 *  taskId 严格校验 UUID v4 形态（防路径穿越）；每次请求搭车清理过期结果（FR-306）。 */
import { readOutcome, sweepOldResults } from '@/lib/result-store';
import { recordOutcome } from '@/lib/session-store';

const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(_req: Request, ctx: { params: Promise<{ taskId: string }> }): Promise<Response> {
  const { taskId } = await ctx.params; // Next 15 请求 API：params 为 Promise
  sweepOldResults(); // FR-306 定期清理（mtime 搭车，免额外定时器）
  if (!TASK_ID_RE.test(taskId)) {
    return Response.json({ ok: false, reason: '非法 taskId' }, { status: 400 });
  }
  const outcome = readOutcome(taskId);
  if (outcome) recordOutcome(taskId, outcome); // 幂等回填：仅 pending 更新，重复轮询不会覆盖
  return Response.json(outcome ? { found: true, outcome } : { found: false });
}

export async function HEAD(): Promise<Response> {
  return new Response(null, { status: 405 });
}
