/** 规格编辑后重新生成（FR-603 编辑扩展）。
 *
 *  语义只有一种：**改承诺 → 重新翻译 → 重新过闸**。
 *  不做「按新规格给旧代码打补丁」——那会立刻造出「人审的规格」与「机器跑的代码」两个版本，
 *  而这套系统的全部价值就在于这两者是同一件事。所以这里没有「仅保存规格」的入口，
 *  要保存就必须连代码一起重出，并且重走静态审查（人改了规格不构成任何信任提升）。
 *
 *  三处必须诚实的地方：
 *   1. 编辑过的规格同样是不可信输入，走与模型产物同一套收口（applySpecEdit）；
 *   2. 强制边界声明人删不掉，删了会被补回，且补回哪几条要如实返回（不静默）；
 *   3. mock 模式的关键词夹具**不读规格**（按问题匹配固定代码），此时改了规格代码不会变。
 *      返回 specApplied=false，界面必须说明「夹具模式规格未参与生成」——不能让人
 *      以为编辑生效了，那比不给编辑更糟。
 */
import {
  applySpecEdit,
  renderSpecForPrompt,
  type AlgorithmSpec,
  type IntentSpec,
} from '@barbican/shared';
import { generateCode, resolveLlm, stripFences } from './llm';
import type { LlmOverride } from './llm-config';
import { SYSTEM_PROMPT, buildRetryPrompt, buildUserPrompt } from './prompt';
import { reviewCode } from './ast-review';

export interface RespecOutcome {
  ok: boolean;
  code?: string;
  /** 收口后的新版规格（含 revisedFrom 版本链）。规格被拒时缺省。 */
  spec?: AlgorithmSpec;
  /** 被系统补回的强制边界声明：人删过，系统加回来了。界面要逐条告知。 */
  restored?: string[];
  /** 本次生成是否真的读了规格。mock 夹具恒为 false（它按问题匹配固定代码）。 */
  specApplied: boolean;
  stage?: 'spec' | 'llm' | 'ast';
  reason?: string;
}

export async function regenerateFromSpec(input: {
  question: string;
  /** 人在界面上提交的规格原文（不可信输入）。 */
  rawSpec: unknown;
  /** 原轮次的意图：用途与对象决定哪些边界声明不可删，必须从服务端权威来源取。 */
  intent: IntentSpec;
  /** 上一版规格 id（构成版本链，不让旧版本被静默替换）。 */
  previousSpecId: string;
  /** 新版规格 id，由调用方生成。 */
  specId: string;
  override?: LlmOverride;
}): Promise<RespecOutcome> {
  const edited = applySpecEdit(input.rawSpec, {
    id: input.specId,
    intentId: input.intent.id,
    usage: input.intent.usage,
    subjectKind: input.intent.subject.kind,
    revisedFrom: input.previousSpecId,
  });
  if (!edited.ok) return { ok: false, stage: 'spec', reason: edited.reason, specApplied: false };

  const llm = resolveLlm(input.override);
  const specApplied = llm.provider !== 'mock';
  const specBlock = renderSpecForPrompt(edited.spec);

  let lastReason = '';
  let lastCode: string | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw: string;
    try {
      raw = await generateCode(
        SYSTEM_PROMPT,
        attempt === 1
          ? buildUserPrompt(input.question, specBlock)
          : buildRetryPrompt(input.question, lastReason, specBlock),
        input.question,
        input.override,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { ok: false, stage: 'llm', reason, spec: edited.spec, restored: edited.restored, specApplied };
    }

    const code = stripFences(raw);
    if (!code) {
      lastReason = 'LLM 返回空代码';
      continue;
    }

    const review = reviewCode(code);
    if (review.ok) {
      return { ok: true, code, spec: edited.spec, restored: edited.restored, specApplied };
    }
    // 拦截时保留代码：中间栏要能高亮标出被拒的那一段（与 /api/run 的语义一致）。
    lastReason = review.reason;
    lastCode = code;
  }

  return {
    ok: false,
    stage: 'ast',
    reason: `${lastReason}（重试后仍未通过）`,
    code: lastCode,
    spec: edited.spec,
    restored: edited.restored,
    specApplied,
  };
}
