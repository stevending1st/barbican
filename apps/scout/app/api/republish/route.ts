/** 改函数代码重发新版本（B 路径调试）：POST /api/republish。
 *
 *  用途：人在面板上改了已注册函数的代码后，按同一份 manifest 承诺注册新版本。
 *  流程：服务端按留档核对函数存在且注册成功过 → AST 审查 → 原样沿用留档 manifest
 *  打包注册信封签名投递 → 返回注册 taskId，前端沿用 /api/result 轮询拿版本递增回执。
 *
 *  与 /api/publish 的差别：publish 为选定方案新生成规格与代码；republish 只换实现，
 *  契约不变——想改契约该走完整发布链路（裁决与探针），不在调试面板顺手换承诺。
 *  失败语义与 /api/ask 一致：request/record 400，其余 200 带 ok:false（ast 拦截时
 *  带回被拒代码，前端标出问题行）。
 */
import { republishFunction } from '@/lib/publish';

export async function POST(req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, stage: 'request', reason: '请求体须为 JSON' }, { status: 400 });
  }
  const src = body as { fnName?: unknown; code?: unknown; conversationId?: unknown } | null;
  if (typeof src?.fnName !== 'string' || typeof src?.code !== 'string') {
    return Response.json({ ok: false, stage: 'request', reason: 'fnName 与 code 均须为字符串' }, { status: 400 });
  }

  const result = await republishFunction({
    fnName: src.fnName,
    code: src.code,
    conversationId: typeof src.conversationId === 'string' ? src.conversationId : null,
  });
  if (!result.ok && (result.stage === 'request' || result.stage === 'record')) {
    return Response.json(result, { status: 400 });
  }
  return Response.json(result);
}
