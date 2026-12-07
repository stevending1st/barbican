/** 生成管线编排（FR-601/603/104）：
 *  问题 → 意图抽取（段1）→ 澄清闸（缺字段则反问、命中§1.4则拒绝）→ 算法规格（段3）
 *  → Prompt → LLM 生成 → 代码清洗 → AST 审查（失败携带原因重试 1 次）→ 签名落盘 outbound。
 *
 *  为什么澄清闸在生成之前：一段没有任何意图约束的代码，事后无法判断它是否回答了用户的问题。
 *  先定「问什么」，再定「怎么算」，最后才是「写代码」——顺序反了，审查就只剩语法检查。
 *
 *  审查拦截时返回可读原因、绝不写盘（FR-104）；成功/拦截响应均携带 code 供前端代码面板展示；
 *  LLM 端点/配置类错误直接失败（非代码约定问题，重试无益）。
 */
import { randomUUID } from 'node:crypto';
import {
  applyClarifyAnswers,
  assessIntent,
  buildIntentDraft,
  describeIntent,
  renderCatalogForPrompt,
  renderSpecForPrompt,
  renderVerdictForPrompt,
  toIntentSpec,
  type AlgorithmSpec,
  type ClarifyAnswer,
  type ClarifyQuestion,
  type FeasibilityVerdict,
  type IntentDraft,
  type IntentSpec,
} from '@barbican/shared';
import { describePolicy, resolveIntentPolicy, type ResolvedIntentPolicy } from './intent-policy';
import { generateCode, stripFences, resolveLlm } from './llm';
import type { LlmOverride } from './llm-config';
import { SYSTEM_PROMPT, buildUserPrompt, buildRetryPrompt } from './prompt';
import { reviewCode } from './ast-review';
import { signAndDeliver } from './sign-deliver';
import { generateSpec } from './spec';
import { runFeasibility } from './feasibility';
import { runCatalogSearch } from './catalog';

export type PipelineStage =
  | 'request'
  | 'intent'
  | 'clarify'
  | 'compliance'
  | 'feasibility'
  | 'spec'
  | 'llm'
  | 'ast'
  | 'sign';

/** 普通失败可用的阶段。把 clarify/compliance/feasibility 排除在外，联合类型才能被正确收窄——
 *  否则「未澄清」「不可行」和「生成失败」在类型上长得一样，前端就得靠猜。 */
export type FailureStage = Exclude<PipelineStage, 'clarify' | 'compliance' | 'feasibility'>;

/** 澄清请求：界面据此渲染反问卡；draft 原样带回，让人看见「系统目前理解成了什么」。
 *  policy 一并带回：界面要靠它说明「用途按哪套口径评估」，而不是自己猜一个默认值写死。 */
export interface ClarifyRequest {
  draft: IntentDraft;
  questions: ClarifyQuestion[];
  policy: ResolvedIntentPolicy;
}

export type PipelineResult =
  /** intent/spec 为可选：/api/run 送的是用户手改的代码，没有经过段1、段3。
   *  不硬塞一份「事后编的规格」——那会让规格失去「执行前已确认」的意义。
   *  verdict 同理可缺：段 2 需要在能取得数据证据时才成立。 */
  | { ok: true; taskId: string; code: string; intent?: IntentSpec; spec?: AlgorithmSpec; verdict?: FeasibilityVerdict }
  /** 需求未澄清：不是错误，是流程的必经一段。前端要以问答卡呈现，而不是错误提示。 */
  | { ok: false; stage: 'clarify'; reason: string; clarify: ClarifyRequest }
  /** 命中 §1.4 能力边界：继续提问解决不了，必须改用途或放弃。 */
  | { ok: false; stage: 'compliance'; reason: string; rule: string }
  /** 可行性裁决为不可行：**不生成代码**。带裁决本体回去，界面要能说清「哪一条算不出来、缺什么」。
   *  intent 一并带回：这一轮没有 taskId，会话留痕只能靠它还原「当时按什么理解判的不可行」。 */
  | { ok: false; stage: 'feasibility'; reason: string; verdict: FeasibilityVerdict; intent?: IntentSpec }
  | { ok: false; stage: FailureStage; reason: string; code?: string };

const MAX_QUESTION_LENGTH = 2000;

/** 终端日志（PRD 6.2 三屏演示：左屏展示生成代码与拦截过程；[斥候] 前缀对齐 [城门]/[瓮城]）。 */
const log = (...args: unknown[]) => console.log('[斥候]', ...args);

const PROVIDER_SOURCE_LABELS: Record<'ui' | 'env' | 'default', string> = {
  ui: 'UI 设置',
  env: '环境变量',
  default: '默认',
};

export interface PipelineOptions {
  /** 人在澄清卡上给出的回答（累计传入：第 2 轮要把第 1 轮的也带上）。 */
  answers?: ClarifyAnswer[];
}

export async function runPipeline(
  rawQuestion: string,
  override?: LlmOverride,
  options?: PipelineOptions,
): Promise<PipelineResult> {
  // 边界校验（系统边界：不可信外部输入）。
  const question = rawQuestion.trim();
  if (!question) return { ok: false, stage: 'request', reason: '问题不能为空' };
  if (question.length > MAX_QUESTION_LENGTH) {
    return { ok: false, stage: 'request', reason: `问题过长（上限 ${MAX_QUESTION_LENGTH} 字符）` };
  }

  // 运行时配置日志（仅非敏感项：provider/model 及其来源，绝不含密钥）。
  const llm = resolveLlm(override);
  const modeDesc = llm.provider === 'mock' ? '关键词夹具' : llm.model ? `model=${llm.model}` : 'model 未配置';
  log(`本次生成配置：provider=${llm.provider}（${PROVIDER_SOURCE_LABELS[llm.providerSource]}） ${modeDesc}`);

  // ---- 段 1：意图 ----
  // 不调模型：粒度、标识、目标都能从原话确定性推出（见 shared/intent.ts），
  // 让模型再复述一遍只会引入「同一句话两个答案」的分叉。
  // 人的回答只叠加 usage —— 其余字段客户端给了也不收，它们不是人能定的事。
  let draft = buildIntentDraft(question);
  if (options?.answers?.length) {
    const applied = applyClarifyAnswers(draft, options.answers);
    if (!applied.ok) return { ok: false, stage: 'intent', reason: applied.reason };
    draft = applied.draft;
  }

  // 每次请求重新解析：进程内的环境变量在启动时固定，但读一次存成模块常量会让
  // 「改配置 → 行为不变」 silently 成立，而人以为改了。重新解析至少保证拿到的是当前值。
  const policy = resolveIntentPolicy();
  log(`用途策略：${describePolicy(policy)}`);
  if (policy.warning) log(`⚠ ${policy.warning}`);

  const assessment = assessIntent(draft, policy);
  if (assessment.rejection) {
    log(`意图命中能力边界（${assessment.rejection.rule}），终止：${assessment.rejection.detail}`);
    return { ok: false, stage: 'compliance', reason: assessment.rejection.detail, rule: assessment.rejection.rule };
  }
  if (!assessment.complete) {
    log(`需求未澄清，反问 ${assessment.questions.length} 项：${assessment.questions.map((q) => q.field).join(', ')}`);
    return {
      ok: false,
      stage: 'clarify',
      reason: '需求尚未澄清，需先确认用途',
      clarify: { draft, questions: assessment.questions, policy },
    };
  }

  const intent = toIntentSpec(draft, `intent-${randomUUID()}`, policy);
  log(`意图已澄清 · ${describeIntent(intent)}`);

  // ---- 段 1.5：数据侦察 ----
  // 分析顺序的掉头：不再「AI 先想好要什么、再假设库里有什么」，而是先把库里与问题相关的
  // 真实条目取回来，连同问题一起交给 AI——由 AI 判断哪些数据对回答有用，方案与规格里的
  // 每个字段词都能落到一份真实资源上。检索走与探针相同的签名通道（域 1 不直接碰库）；
  // 失败不阻断流程，但降级原因会写进裁决备注（见 runFeasibility）。
  const catalog = await runCatalogSearch(question, override);
  log(
    catalog.ok
      ? `数据侦察：检索词 [${catalog.keywords.join(' / ')}]，取回 ${catalog.rows.length} 条相关资源`
      : `数据侦察跳过：${catalog.reason ?? '未执行'}`,
  );

  // ---- 段 2：可行性裁决 ----
  // 位置在段 3 之前：不可行的需求不该先花一次规格生成与一次代码生成才被发现。
  // 裁决规则在平台侧（shared/feasibility.ts），证据由域 3 的探针取——方案集是声明，
  // 不再是生成代码里那段没人审得了的 PLANS 数组。
  const feasibility = await runFeasibility(question, intent, override, catalog);
  const verdict = feasibility.verdict;
  if (verdict.decision === 'unknown') {
    // 探针没跑成不等于可行：照实说「没做」，并把原因带进结果页。
    log(`可行性裁决未完成，继续生成但需标注：${verdict.probedNote ?? '未执行'}`);
  } else {
    log(`可行性裁决：${verdict.decision} · 数据支撑 ${verdict.scores.dataSupport} · 覆盖 ${verdict.coverageRatio}`);
  }
  if (verdict.decision === 'infeasible') {
    // 多个方案常给出同一条阻断理由（都是「目录里没有这类资源」），去重后再拼，
    // 否则一句同样的原因会念三遍，读起来像系统故障而不是结论。
    const why = [
      ...new Set([
        ...verdict.blockers.filter((b) => b.kind !== 'legal').map((b) => b.detail),
        ...verdict.missing.slice(0, 3),
      ]),
    ].filter(Boolean);
    const reason = why.length ? `已判定不可行：${why.slice(0, 2).join('；')}` : '已判定不可行：现有数据不足以支撑该结论';
    log(`${reason}（不生成代码）`);
    return { ok: false, stage: 'feasibility', reason, verdict, intent };
  }

  // ---- 段 3：算法规格 ----
  const verdictBlock = renderVerdictForPrompt(verdict);
  const catalogBlock = catalog.ok && catalog.rows.length > 0 ? renderCatalogForPrompt(catalog.rows) : undefined;
  const specResult = await generateSpec(question, intent, `spec-${randomUUID()}`, override, verdictBlock, catalogBlock);
  if (!specResult.ok || !specResult.spec) {
    log(`算法规格生成失败：${specResult.reason ?? '未知原因'}`);
    return { ok: false, stage: 'spec', reason: `算法规格生成失败：${specResult.reason ?? '未知原因'}` };
  }
  const spec = specResult.spec;
  log(`算法规格已生成：${spec.steps.length} 步 / ${spec.rules.length} 条规则 / ${spec.caveats.length} 条边界声明`);
  const specBlock = renderSpecForPrompt(spec);

  // ---- 段 4：生成 + 审查（原逻辑保留，唯一差别是提示词里多了已确认的规格） ----
  let lastFailure: { stage: FailureStage; reason: string; code?: string } | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw: string;
    try {
      raw = await generateCode(
        SYSTEM_PROMPT,
        attempt === 1
          ? buildUserPrompt(question, specBlock)
          : buildRetryPrompt(question, lastFailure?.reason ?? '', specBlock),
        question,
        override,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log(`LLM 生成失败：${reason}`);
      return { ok: false, stage: 'llm', reason };
    }

    const code = stripFences(raw);
    if (!code) {
      log(`第 ${attempt} 次：LLM 返回空代码${attempt === 1 ? '，携原因重试' : ''}`);
      lastFailure = { stage: 'llm', reason: 'LLM 返回空代码' };
      continue;
    }

    const review = reviewCode(code);
    if (review.ok) {
      try {
        const { taskId } = signAndDeliver(code, { specId: spec.id, outputSchema: spec.outputSchema });
        log(`生成代码已通过审查，签名投递（taskId: ${taskId}）：`);
        console.log(code); // PRD 6.2 场景 1：外网终端打印生成代码
        return { ok: true, taskId, code, intent, spec, verdict };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        log(`签名与投递失败：${reason}`);
        return { ok: false, stage: 'sign', reason };
      }
    }
    // PRD 6.2 场景 2：外网终端打印被拦截代码与原因（含重试轮次，演示戏剧点）。
    log(`静态审查拦截（第 ${attempt} 次）：${review.reason}`);
    console.log(code);
    lastFailure = { stage: 'ast', reason: review.reason, code };
  }

  // 两次尝试均失败（循环出口必已置 lastFailure，?? 仅为类型收敛）。
  const last: { stage: FailureStage; reason: string; code?: string } =
    lastFailure ?? { stage: 'llm', reason: '生成失败' };
  return { ok: false, stage: last.stage, reason: `${last.reason}（重试后仍未通过）`, code: last.code };
}
