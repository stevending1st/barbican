/** 会话历史列表：GET /api/history?limit=50。
 *  只返回摘要（问题 / 状态 / 行数 / 耗时 / 时间），代码与结果全文走单条详情接口，
 *  避免列表把几十轮代码一起吐给前端。记录缺失或库未就绪时返回空数组，不报错。 */
import { listRecords } from '@/lib/session-store';

// 记录随时新增，禁止构建期静态化/缓存。
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const limitRaw = Number(url.searchParams.get('limit') ?? '50');
  const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
  return Response.json({ ok: true, records: listRecords(limit) });
}
