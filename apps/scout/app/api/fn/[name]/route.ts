/** 函数调用端点（B2）：POST /api/fn/{name}。
 *
 *  这是「函数即服务」对外的入口。它做四件事，顺序不能变：
 *  1. 校验函数名与入参形态（不合法的东西不该占用一次摆渡）；
 *  2. 打包调用信封 { kind:'call', service, version?, params }；
 *  3. 用域 1 私钥签名后投递到 tmp/outbound —— 与一次性分析走同一条通道、同一套验签；
 *  4. 返回 taskId，前端用既有的 /api/result/{taskId} 轮询结果。
 *
 *  为什么调用方拿不到函数实现：域 1 只声明「调哪个函数、带什么参数」，实现由域 3 按
 *  codeHash 从注册表取。这条约束是「卖函数不卖数据」在接口层的具体表现——调用方即使
 *  抓包也只能看到信封，看不到业务代码，更拿不到库结构。
 *
 *  为什么端点不放域 3：域 3 一旦监听端口，三域隔离叙事就要改口（数据平面单向、服务平面
 *  双向）。当前把端点在域 1，好处是隔离模型零改动；代价是瓮城的状态只能间接暴露（结果里
 *  回传 codeHash）。等做到硬件 TEE（M3），端点应随服务一起进入 TEE 内部。
 */
import { LIMITS, type CallEnvelope } from '@barbican/shared';
import { signAndDeliverCall } from '@/lib/sign-deliver';

/** 函数名规则与注册表 manifest.name 一致；版本须为语义化前缀形态。 */
const NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/i;
const VERSION_RE = /^\d+\.\d+\.\d+/;

export async function POST(req: Request, ctx: { params: Promise<{ name: string }> }): Promise<Response> {
  const { name } = await ctx.params;

  if (!NAME_RE.test(name)) {
    return Response.json({ ok: false, stage: 'request', reason: '函数名不合法' }, { status: 400 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    // 允许空体：零参数函数即「不带 body 直接调」，不该被迫构造一个空对象。
    body = {};
  }

  const rawVersion = (body as { version?: unknown } | null)?.version;
  if (rawVersion !== undefined && (typeof rawVersion !== 'string' || !VERSION_RE.test(rawVersion))) {
    return Response.json({ ok: false, stage: 'request', reason: 'version 形态不合法' }, { status: 400 });
  }

  const rawParams = (body as { params?: unknown } | null)?.params;
  if (rawParams !== undefined && (typeof rawParams !== 'object' || rawParams === null || Array.isArray(rawParams))) {
    return Response.json({ ok: false, stage: 'request', reason: 'params 必须是对象' }, { status: 400 });
  }
  const params = (rawParams as Record<string, unknown> | undefined) ?? {};

  // 与域 3 的入参上限同源：超限的调用必然在瓮城被拒，提前在域 1 说明白，省一次摆渡。
  const size = Buffer.byteLength(JSON.stringify(params), 'utf8');
  if (size > LIMITS.maxCallParamsBytes) {
    return Response.json(
      { ok: false, stage: 'request', reason: `入参超出体积上限（${LIMITS.maxCallParamsBytes} 字节）` },
      { status: 400 },
    );
  }

  const envelope: CallEnvelope = {
    kind: 'call',
    service: name,
    ...(typeof rawVersion === 'string' ? { version: rawVersion } : {}),
    params,
  };

  try {
    const { taskId } = signAndDeliverCall(envelope);
    console.log(`[斥候] 函数调用已签名投递（taskId: ${taskId}）：${name}${envelope.version ? `@${envelope.version}` : ''}`);
    return Response.json({ ok: true, taskId, service: name, paramsBytes: size });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(`[斥候] 调用投递失败：${reason}`);
    return Response.json({ ok: false, stage: 'sign', reason });
  }
}
