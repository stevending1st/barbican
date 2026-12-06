/** 提交 API（FR-401 接口契约，为 M5 铺路）：POST /api/ask。
 *  成功同步返回 { ok: true, taskId, code }（前端据此轮询结果端点，结果端点 M5 落地；code 供中间栏代码编辑器展示）；
 *  审查拦截/生成失败返回 { ok: false, stage, reason }（可读原因，FR-404 展示；
 *  审查拦截时不写 outbound）；畸形请求 400。
 *  可选 llm 字段 = UI 运行时模型 override（见 lib/llm-config.ts）：免重启即生效；
 *  空串字段视为未设置（回落服务端 env）；本层只做边界校验，绝不记录密钥值。 */
import { runPipeline } from '@/lib/pipeline';
import { resolveLlm } from '@/lib/llm';
import { ensureConversation, isConversationId, recordAsk } from '@/lib/session-store';
import type { LlmOverride } from '@/lib/llm-config';

/** 解析单字段：undefined→未设置；非字符串→非法；trim 后空串→视为未设置。 */
function parseLlmField(src: Record<string, unknown>, field: string): { ok: true; value?: string } | { ok: false; reason: string } {
  const raw = src[field];
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'string') return { ok: false, reason: `llm.${field} 须为字符串` };
  const trimmed = raw.trim();
  return { ok: true, value: trimmed === '' ? undefined : trimmed };
}

/** 可选 llm 字段边界校验：畸形→原因（路由层置 400）；未知多余字段忽略（与既有宽容风格一致）。 */
function parseLlmOverride(raw: unknown): { ok: true; override?: LlmOverride } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'llm 须为对象' };
  const src = raw as Record<string, unknown>;
  const override: LlmOverride = {};

  const providerParsed = parseLlmField(src, 'provider');
  if (!providerParsed.ok) return { ok: false, reason: providerParsed.reason };
  if (providerParsed.value !== undefined) {
    const lowered = providerParsed.value.toLowerCase();
    if (lowered !== 'mock' && lowered !== 'openai') return { ok: false, reason: 'llm.provider 须为 mock 或 openai' };
    override.provider = lowered;
  }
  for (const field of ['model', 'baseUrl', 'apiKey'] as const) {
    const parsed = parseLlmField(src, field);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    if (parsed.value !== undefined) override[field] = parsed.value;
  }
  return { ok: true, override: Object.keys(override).length > 0 ? override : undefined };
}

export async function POST(req: Request): Promise<Response> {
  // 边界校验：畸形 body / 字段类型错误 → 400。
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, stage: 'request', reason: '请求体须为 JSON' }, { status: 400 });
  }
  const parsedBody = body as { question?: unknown; llm?: unknown; conversationId?: unknown } | null;
  const question = parsedBody?.question;
  if (typeof question !== 'string') {
    return Response.json({ ok: false, stage: 'request', reason: 'question 须为字符串' }, { status: 400 });
  }
  // 可选 conversationId：带上就是续写既有会话，不带则开新会话（标题取本次问题）。
  // 严格校验形态：它会进 SQL 参数与 URL，不接受任意字符串。
  const rawConversationId = parsedBody?.conversationId;
  if (rawConversationId !== undefined && rawConversationId !== null && typeof rawConversationId !== 'string') {
    return Response.json({ ok: false, stage: 'request', reason: 'conversationId 须为字符串' }, { status: 400 });
  }
  const conversationId = isConversationId(rawConversationId) ? rawConversationId : null;
  const llmParsed = parseLlmOverride(parsedBody?.llm);
  if (!llmParsed.ok) {
    return Response.json({ ok: false, stage: 'request', reason: llmParsed.reason }, { status: 400 });
  }
  const result = await runPipeline(question, llmParsed.override);
  // 会话留痕：只记投递成功的轮次（被拦截/生成失败没有 taskId，无法与结果关联）。
  // 记录失败不影响响应——留痕是旁路，不是主链路。
  let activeConversationId: string | null = null;
  if (result.ok) {
    const provider = resolveLlm(llmParsed.override).provider;
    activeConversationId = ensureConversation(question.trim(), conversationId);
    recordAsk({
      taskId: result.taskId,
      question: question.trim(),
      code: result.code,
      source: provider === 'mock' ? 'mock' : 'llm',
      conversationId: activeConversationId,
    });
  }
  // conversationId 回传前端：前端据此续写同一会话，不必自己生成 id。
  return Response.json(activeConversationId ? { ...result, conversationId: activeConversationId } : result);
}
