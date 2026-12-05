/** 生成管线编排：问题 → Prompt → LLM 生成 → 代码清洗 → AST 审查（失败携带原因重试 1 次）
 *  → 签名落盘 outbound。审查拦截时返回可读原因、绝不写盘（FR-104）；
 *  LLM 端点/配置类错误直接失败（非代码约定问题，重试无益）；重试机制对应 PRD 风险表。 */
import { generateCode, stripFences } from './llm';
import { SYSTEM_PROMPT, buildUserPrompt, buildRetryPrompt } from './prompt';
import { reviewCode } from './ast-review';
import { signAndDeliver } from './sign-deliver';

export type PipelineStage = 'request' | 'llm' | 'ast' | 'sign';

export type PipelineResult =
  | { ok: true; taskId: string }
  | { ok: false; stage: PipelineStage; reason: string; code?: string };

const MAX_QUESTION_LENGTH = 2000;

export async function runPipeline(rawQuestion: string): Promise<PipelineResult> {
  // 边界校验（系统边界：不可信外部输入）。
  const question = rawQuestion.trim();
  if (!question) return { ok: false, stage: 'request', reason: '问题不能为空' };
  if (question.length > MAX_QUESTION_LENGTH) {
    return { ok: false, stage: 'request', reason: `问题过长（上限 ${MAX_QUESTION_LENGTH} 字符）` };
  }

  let lastFailure: { stage: PipelineStage; reason: string; code?: string } | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw: string;
    try {
      raw = await generateCode(
        SYSTEM_PROMPT,
        attempt === 1 ? buildUserPrompt(question) : buildRetryPrompt(question, lastFailure?.reason ?? ''),
        question,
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
    if (review.ok) {
      try {
        const { taskId } = signAndDeliver(code);
        return { ok: true, taskId };
      } catch (err) {
        return { ok: false, stage: 'sign', reason: err instanceof Error ? err.message : String(err) };
      }
    }
    lastFailure = { stage: 'ast', reason: review.reason, code };
  }

  // 两次尝试均失败（循环出口必已置 lastFailure，?? 仅为类型收敛）。
  const last = lastFailure ?? { stage: 'llm' as PipelineStage, reason: '生成失败' };
  return { ok: false, stage: last.stage, reason: `${last.reason}（重试后仍未通过）`, code: last.code };
}
