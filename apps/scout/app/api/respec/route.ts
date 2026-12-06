/** 规格编辑 API（FR-603 编辑扩展）：POST /api/respec。
 *
 *  为什么需要独立入口：/api/run 只跑人给的代码，/api/ask 从意图重走全流程。
 *  规格编辑夹在两者之间——意图与裁决已定，只有「承诺文本」被人改了，需要重新翻译成代码。
 *  塞进任何一个既有入口都会让那个入口的语义变模糊（/api/run 会变成「有时会调模型」）。
 *
 *  入参 `{ taskId, spec, llm? }`：
 *   - `taskId` 是「要改哪一轮」，只作**查询键**。新任务标识仍由签名投递随机生成，
 *     不接受客户端指定——否则调用方可复用标识覆盖结果文件（与 /api/run 同一条理由）。
 *   - `spec` 是整份规格而非 diff：界面提交的就是人审阅时看到的全文。用 diff 的话，
 *     「他到底改了什么」会变成一次服务端推断，而版本链需要的是事实。
 *   - 用途与对象**不从请求取**，从库里该轮的 intent 取。它们是强制边界声明的输入，
 *     由客户端说等于让被约束方自己填约束。
 *
 *  拦截不写库：与 /api/run 一致，AST 未通过的代码不落 outbound、不留记录。
 *  代价是「这一版被拦的规格也不入库」——库只记录真正跑过的东西，不记录试图跑的东西。
 */
import { randomUUID } from 'node:crypto';
import { getRecord, isConversationId, recordAsk } from '@/lib/session-store';
import { parseLlmOverride } from '@/lib/llm-config';
import { regenerateFromSpec } from '@/lib/respec';
import { signAndDeliver } from '@/lib/sign-deliver';

export async function POST(req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, stage: 'request', reason: '请求体须为 JSON' }, { status: 400 });
  }
  const parsed = body as { taskId?: unknown; spec?: unknown; llm?: unknown } | null;

  const taskId = parsed?.taskId;
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    return Response.json({ ok: false, stage: 'request', reason: 'taskId 须为非空字符串' }, { status: 400 });
  }
  const spec = parsed?.spec;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return Response.json({ ok: false, stage: 'request', reason: 'spec 须为对象' }, { status: 400 });
  }
  const llmParsed = parseLlmOverride(parsed?.llm);
  if (!llmParsed.ok) {
    return Response.json({ ok: false, stage: 'request', reason: llmParsed.reason }, { status: 400 });
  }

  const record = getRecord(taskId.trim());
  if (!record) {
    return Response.json({ ok: false, stage: 'request', reason: '找不到该轮记录' }, { status: 404 });
  }
  // 没有意图就没有「用途与对象」，也就推不出哪些边界声明不可删。此处不猜一个默认用途，
  // 而是明说缺什么——猜出来的强制声明看起来一样，责任归属却完全不同。
  if (!record.intent) {
    return Response.json(
      { ok: false, stage: 'request', reason: '该轮没有意图记录（老版本写入或手工重跑），无法确定责任边界，不能按规格重生成' },
      { status: 409 },
    );
  }
  if (!record.spec) {
    return Response.json(
      { ok: false, stage: 'request', reason: '该轮没有算法规格记录，无法建立版本链' },
      { status: 409 },
    );
  }

  const specId = `spec-${randomUUID()}`;
  const outcome = await regenerateFromSpec({
    question: record.question,
    rawSpec: spec,
    intent: record.intent,
    previousSpecId: record.spec.id,
    specId,
    override: llmParsed.override,
  });

  if (!outcome.ok || !outcome.code) {
    console.log(`[斥候] 按编辑后规格重生成未通过（${outcome.stage}）：${outcome.reason ?? '未知原因'}`);
    return Response.json({
      ok: false,
      stage: outcome.stage ?? 'spec',
      reason: outcome.reason ?? '未知原因',
      code: outcome.code,
      spec: outcome.spec,
      restored: outcome.restored,
      specApplied: outcome.specApplied,
    });
  }

  try {
    const delivered = signAndDeliver(outcome.code, {
      specId: outcome.spec?.id,
      outputSchema: outcome.spec?.outputSchema,
    });
    const restoredNote = outcome.restored?.length ? `；系统补回 ${outcome.restored.length} 条强制边界声明` : '';
    console.log(
      `[斥候] 按编辑后规格重生成并通过审查，签名投递（taskId: ${delivered.taskId}，${outcome.specApplied ? '规格已参与生成' : '夹具模式未读规格'}${restoredNote}）：`,
    );
    console.log(outcome.code);

    // 续写原会话：规格编辑是同一段对话里的一次修订，不是新话题。
    const conversationId = isConversationId(record.conversationId) ? record.conversationId : null;
    recordAsk({
      taskId: delivered.taskId,
      question: record.question,
      code: outcome.code,
      // 代码仍由模型生成，只是输入多了一份人改过的规格，所以 code_source 保持 llm。
      source: 'llm',
      conversationId,
      intent: record.intent,
      spec: outcome.spec,
      specSource: 'edited',
      verdict: record.verdict,
    });

    return Response.json({
      ok: true,
      taskId: delivered.taskId,
      code: outcome.code,
      spec: outcome.spec,
      restored: outcome.restored,
      specApplied: outcome.specApplied,
      ...(conversationId ? { conversationId } : {}),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(`[斥候] 签名与投递失败：${reason}`);
    return Response.json({ ok: false, stage: 'sign', reason, code: outcome.code });
  }
}
