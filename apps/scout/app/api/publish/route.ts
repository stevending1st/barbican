/** 发布接口（B 路径）：POST /api/publish。
 *
 *  用途：把裁决卡上人选定的**一个**可落地方案注册为可反复调用的函数。
 *  流程：服务端按留档核对方案 → 按方案收窄裁决重新生成规格与代码 → AST 审查
 *  → 打包注册信封签名投递 → 返回注册 taskId，前端沿用 /api/result 轮询。
 *
 *  与 /api/run 的差别：run 是重跑既有代码，publish 是为选定方案新生成一份制品并
 *  请求注册——注册是写操作，写进注册表的脏制品会长期影响对外服务，所以 AST 审查
 *  与留档一步都不能省；version 与 limits 由域 3 分配，这里不指定。
 */
import { publishFunction } from '@/lib/publish';
import type { LlmOverride } from '@/lib/llm-config';

export async function POST(req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, stage: 'request', reason: '请求体须为 JSON' }, { status: 400 });
  }
  const src = body as { taskId?: unknown; plan?: unknown; fnName?: unknown; llm?: unknown } | null;
  if (typeof src?.taskId !== 'string' || typeof src?.plan !== 'string' || typeof src?.fnName !== 'string') {
    return Response.json({ ok: false, stage: 'request', reason: 'taskId、plan 与 fnName 均须为字符串' }, { status: 400 });
  }

  const result = await publishFunction({
    taskId: src.taskId,
    plan: src.plan,
    fnName: src.fnName,
    override: (src.llm ?? undefined) as LlmOverride | undefined,
  });
  // 失败阶段映射：request/record/plan 是调用方的问题（400）；其余是管线问题（200 带 ok:false，
  // 与 /api/ask 的失败语义一致，前端按 stage 分流渲染）。
  if (!result.ok && (result.stage === 'request' || result.stage === 'record' || result.stage === 'plan')) {
    return Response.json(result, { status: 400 });
  }
  return Response.json(result);
}
