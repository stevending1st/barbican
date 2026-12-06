/** 注册发布核心（B 路径）：把一轮已成功的一次性分析，按人选定的方案收窄后
 *  重新生成规格与代码，打包注册信封签名投递进瓮城。
 *
 *  为什么不直接把那一轮的代码登记进去：那一轮的规格与代码是**全部可落地方案的合集**，
 *  而用户在裁决卡上选的是其中一个方案。把合集登记成函数，函数对外承诺的清单（manifest）
 *  与它实际算的东西就对不上——注册是长期承诺，必须按选定方案重新生成，让「函数名、
 *  清单、代码」三者说的是同一件事。
 *
 *  为什么入口是已完成的 taskId 而不是前端传来的 question：规格、裁决、意图都以
 *  服务端留档为准（session-store），前端传什么一律不信。方案必须出现在当时裁决的
 *  可落地清单里——拿一个没被探针核实过的方案注册，等于绕过可行性裁决。 */
import { randomUUID } from 'node:crypto';
import {
  LIMITS,
  renderSpecForPrompt,
  renderVerdictForPrompt,
  type AlgorithmSpec,
} from '@barbican/shared';
import { generateCode, stripFences } from './llm';
import type { LlmOverride } from './llm-config';
import { SYSTEM_PROMPT, buildUserPrompt, buildRetryPrompt } from './prompt';
import { reviewCode } from './ast-review';
import { signAndDeliverRegister } from './sign-deliver';
import { generateSpec } from './spec';
import { getRecord, recordAsk } from './session-store';

export type PublishStage = 'request' | 'record' | 'plan' | 'spec' | 'llm' | 'ast' | 'sign' | 'size';

export type PublishResult =
  | { ok: true; taskId: string; fnName: string; code: string; spec: AlgorithmSpec }
  | { ok: false; stage: PublishStage; reason: string; code?: string };

/** 函数名规则与注册表 manifest.name / parseRegisterEnvelope 同一条：2-64 位小写字母、
 *  数字或连字符。前端传大写就静默转小写？不行——函数名是长期对外承诺，拼错的
 *  名字该被拒绝而不是被悄悄改掉，否则用户以为注册的是 A，调用的是 a。 */
const FN_NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

export async function publishFunction(input: {
  taskId: string;
  plan: string;
  fnName: string;
  override?: LlmOverride;
}): Promise<PublishResult> {
  const taskId = input.taskId.trim();
  const plan = input.plan.trim();
  const fnName = input.fnName.trim();
  if (!taskId || !plan || !fnName) {
    return { ok: false, stage: 'request', reason: 'taskId、plan 与 fnName 均不能为空' };
  }
  if (!FN_NAME_RE.test(fnName)) {
    return { ok: false, stage: 'request', reason: '函数名须为 2-64 位小写字母、数字或连字符' };
  }

  // ---- 以服务端留档为准 ----
  const record = getRecord(taskId);
  if (!record) return { ok: false, stage: 'record', reason: '找不到该轮记录，无法发布' };
  if (!record.intent || !record.spec || !record.verdict) {
    return { ok: false, stage: 'record', reason: '该轮缺少意图、规格或裁决留档（老记录不可发布）' };
  }
  if (record.status !== 'done' || !record.outcome?.ok) {
    return { ok: false, stage: 'record', reason: '只有执行成功的一轮才能发布为函数' };
  }

  // ---- 方案必须出自当时的可落地清单 ----
  const chosen = (record.verdict.plans ?? []).find((p) => p.plan === plan);
  if (!chosen) {
    const known = (record.verdict.plans ?? []).map((p) => p.plan).join('、') || '（无）';
    return { ok: false, stage: 'plan', reason: `该轮裁决中没有方案「${plan}」。当时的方案：${known}` };
  }
  if (chosen.landableRegions === 0) {
    return { ok: false, stage: 'plan', reason: '该方案在裁决中不可落地，不能注册为函数' };
  }

  // ---- 按选定方案收窄裁决，重新走段 3 → 段 4 ----
  // 只把选中方案留给规格生成：renderVerdictForPrompt 渲染的是 verdict.plans，
  // 收窄后 prompt 里的「规格只允许覆盖可落地方案」就只指向这一条。
  const narrowed = { ...record.verdict, plans: [chosen] };
  const specId = `spec-${randomUUID()}`;
  const specResult = await generateSpec(record.question, record.intent, specId, input.override, renderVerdictForPrompt(narrowed));
  if (!specResult.ok || !specResult.spec) {
    return { ok: false, stage: 'spec', reason: `算法规格生成失败：${specResult.reason ?? '未知原因'}` };
  }
  const spec = specResult.spec;
  const specBlock = renderSpecForPrompt(spec);

  let lastFailure: { stage: 'llm' | 'ast'; reason: string; code?: string } | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw: string;
    try {
      raw = await generateCode(
        SYSTEM_PROMPT,
        attempt === 1
          ? buildUserPrompt(record.question, specBlock)
          : buildRetryPrompt(record.question, lastFailure?.reason ?? '', specBlock),
        record.question,
        input.override,
      );
    } catch (err) {
      return { ok: false, stage: 'llm', reason: err instanceof Error ? err.message : String(err) };
    }
    const code = stripFences(raw);
    if (!code) {
      lastFailure = { stage: 'llm', reason: 'LLM 返回空代码' };
      continue;
    }
    const review = reviewCode(code);
    if (!review.ok) {
      lastFailure = { stage: 'ast', reason: review.reason, code };
      continue;
    }

    // ---- 打包注册信封并投递 ----
    // 版本与 limits 刻意不在信封里：前者由注册表按同名额分配，后者由平台预算覆盖。
    const envelope = {
      kind: 'register' as const,
      specId: spec.id,
      code,
      manifest: {
        name: fnName,
        summary: chosen.out ? `${chosen.plan}（${chosen.out}）` : chosen.plan,
        inputs: spec.inputs,
        outputSchema: spec.outputSchema,
        caveats: spec.caveats,
      },
    };
    const bytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    if (bytes > LIMITS.maxTaskBytes) {
      return { ok: false, stage: 'size', reason: `注册信封超出摆渡上限（${LIMITS.maxTaskBytes} 字节）`, code };
    }
    try {
      const delivery = signAndDeliverRegister(envelope);
      // 注册轮次照常留档：前端沿用 /api/result 轮询，回执里的 registered 字段
      // 区分「这是一次登记」与一次执行。
      recordAsk({
        taskId: delivery.taskId,
        question: `注册函数 ${fnName}（方案：${chosen.plan}）`,
        code,
        source: 'llm',
        conversationId: record.conversationId,
        intent: record.intent,
        spec,
      });
      return { ok: true, taskId: delivery.taskId, fnName, code, spec };
    } catch (err) {
      return { ok: false, stage: 'sign', reason: err instanceof Error ? err.message : String(err), code };
    }
  }
  return {
    ok: false,
    stage: lastFailure?.stage ?? 'llm',
    reason: `${lastFailure?.reason ?? '生成失败'}（重试后仍未通过）`,
    code: lastFailure?.code,
  };
}
