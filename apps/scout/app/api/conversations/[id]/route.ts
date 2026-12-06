/** 会话详情：GET /api/conversations/{id} —— 含每一轮的问题、生成代码与执行结果，供界面顺序回放。
 *  id 严格校验 UUID v4 形态（与 taskId 同规则，防路径穿越式拼接）。 */
import { getConversation, isConversationId } from '@/lib/session-store';

export const dynamic = 'force-dynamic';

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params; // Next 15：params 为 Promise
  if (!isConversationId(id)) {
    return Response.json({ ok: false, reason: '非法会话 id' }, { status: 400 });
  }
  const conversation = getConversation(id);
  if (!conversation) return Response.json({ ok: false, reason: '会话不存在' }, { status: 404 });
  return Response.json({ ok: true, conversation });
}
