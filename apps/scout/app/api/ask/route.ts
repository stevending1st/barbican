/** 提交 API（FR-401 接口契约，为 M5 铺路）：POST /api/ask。
 *  成功同步返回 { ok: true, taskId }（前端据此轮询结果端点，结果端点 M5 落地）；
 *  审查拦截/生成失败返回 { ok: false, stage, reason }（可读原因，FR-404 展示；
 *  审查拦截时不写 outbound）；畸形请求 400。 */
import { runPipeline } from '@/lib/pipeline';

export async function POST(req: Request): Promise<Response> {
  // 边界校验：畸形 body / 字段类型错误 → 400。
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, stage: 'request', reason: '请求体须为 JSON' }, { status: 400 });
  }
  const question = (body as { question?: unknown } | null)?.question;
  if (typeof question !== 'string') {
    return Response.json({ ok: false, stage: 'request', reason: 'question 须为字符串' }, { status: 400 });
  }
  const result = await runPipeline(question);
  return Response.json(result);
}
