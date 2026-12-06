/** 会话详情：GET /api/history/{taskId} —— 含生成代码与执行结果，供界面回放某一轮。
 *  taskId 严格校验 UUID v4 形态（与结果端点同规则，防路径穿越式拼接）。 */
import { getRecord } from '@/lib/session-store';

const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(_req: Request, ctx: { params: Promise<{ taskId: string }> }): Promise<Response> {
  const { taskId } = await ctx.params; // Next 15：params 为 Promise
  if (!TASK_ID_RE.test(taskId)) {
    return Response.json({ ok: false, reason: '非法 taskId' }, { status: 400 });
  }
  const record = getRecord(taskId);
  if (!record) return Response.json({ ok: false, reason: '记录不存在' }, { status: 404 });
  return Response.json({ ok: true, record });
}
