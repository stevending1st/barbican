/** 会话列表：GET /api/conversations?limit=50。
 *  一次「新建对话」对应一条会话，返回标题、轮次数、状态统计与最后活跃时间；
 *  每轮的问题/代码/结果走详情接口（/api/conversations/{id}），避免列表把几十轮代码一起吐给前端。
 *  库未就绪或读取失败时返回空数组，不报错（留痕是旁路）。 */
import { listConversations } from '@/lib/session-store';

// 会话随时新增，禁止构建期静态化/缓存。
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const limitRaw = Number(url.searchParams.get('limit') ?? '50');
  const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
  return Response.json({ ok: true, conversations: listConversations(limit) });
}
