/** 运行接口（FR-401 的编辑扩展）：POST /api/run。
 *
 *  用途：把中间栏代码编辑器里「用户手工修改后的代码」重新投递执行。与 /api/ask 的区别是
 *  不经过 LLM 生成，所以不存在生成/重试环节；但安全审查与签名投递一步都不能少——
 *  手工编辑不构成任何信任提升，AST 审查仍是唯一闸门（FR-104）。
 *
 *  设计取舍：不接受前端传入的 taskId。任务标识一律由服务端随机生成，
 *  否则调用方可以复用历史标识覆盖结果文件（IDOR 式风险）。
 *
 *  返回结构与 /api/ask 对齐（{ ok, taskId, code } / { ok:false, stage, reason, code }），
 *  前端可直接复用同一套轮询与面板状态机。 */
import { LIMITS } from '@barbican/shared';
import { reviewCode } from '@/lib/ast-review';
import { signAndDeliver } from '@/lib/sign-deliver';
import { ensureConversation, isConversationId, recordAsk } from '@/lib/session-store';
import type { PipelineResult } from '@/lib/pipeline';

export async function POST(req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, stage: 'request', reason: '请求体须为 JSON' }, { status: 400 });
  }

  const code = (body as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') {
    return Response.json({ ok: false, stage: 'request', reason: 'code 须为字符串' }, { status: 400 });
  }
  if (code.trim() === '') {
    return Response.json({ ok: false, stage: 'request', reason: '代码不能为空' }, { status: 400 });
  }
  // 可选 question：前端带上"这轮改动是围绕哪个问题做的"，历史记录才能追溯；缺失时用占位文案。
  const rawQuestion = (body as { question?: unknown } | null)?.question;
  const question = typeof rawQuestion === 'string' && rawQuestion.trim() !== '' ? rawQuestion.trim().slice(0, 2000) : '（编辑后重跑）';
  // 可选 conversationId：续写既有会话（编辑重跑属于同一段对话）；缺失或非法则新开一条。
  const rawConversationId = (body as { conversationId?: unknown } | null)?.conversationId;
  const conversationId = isConversationId(rawConversationId) ? rawConversationId : null;

  // 与城门体积上限同源：超限的投递物在域 2 必然被拦，提前在域 1 拒绝并给出可读原因。
  if (Buffer.byteLength(code, 'utf8') > LIMITS.maxTaskBytes) {
    return Response.json(
      { ok: false, stage: 'request', reason: `代码超出体积上限（${LIMITS.maxTaskBytes} 字节）` },
      { status: 400 },
    );
  }

  const review = reviewCode(code);
  if (!review.ok) {
    // 拦截不写盘：返回 code 供中间栏高亮标注，与 /api/ask 的 blocked 语义一致（FR-404）。
    console.log(`[斥候] 运行前静态审查拦截：${review.reason}`);
    const failure: PipelineResult = { ok: false, stage: 'ast', reason: review.reason, code };
    return Response.json(failure);
  }

  try {
    const { taskId } = signAndDeliver(code);
    console.log(`[斥候] 用户编辑代码通过审查，签名投递（taskId: ${taskId}）：`);
    console.log(code);
    const activeConversationId = ensureConversation(question, conversationId);
    recordAsk({ taskId, question, code, source: 'edited', conversationId: activeConversationId });
    const success: PipelineResult = { ok: true, taskId, code };
    return Response.json(activeConversationId ? { ...success, conversationId: activeConversationId } : success);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(`[斥候] 签名与投递失败：${reason}`);
    const failure: PipelineResult = { ok: false, stage: 'sign', reason, code };
    return Response.json(failure);
  }
}
