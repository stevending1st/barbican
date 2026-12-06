/** 生成管线编排：问题 → Prompt → LLM 生成 → 代码清洗 → AST 审查（失败携带原因重试 1 次）
 *  → 签名落盘 outbound。审查拦截时返回可读原因、绝不写盘（FR-104）；成功/拦截响应均携带 code 供前端代码面板展示；
 *  LLM 端点/配置类错误直接失败（非代码约定问题，重试无益）；重试机制对应 PRD 风险表。 */
import { generateCode, stripFences, resolveLlm } from './llm';
import type { LlmOverride } from './llm-config';
import { SYSTEM_PROMPT, buildUserPrompt, buildRetryPrompt } from './prompt';
import { reviewCode } from './ast-review';
import { signAndDeliver } from './sign-deliver';

export type PipelineStage = 'request' | 'llm' | 'ast' | 'sign';

export type PipelineResult =
  | { ok: true; taskId: string; code: string }
  | { ok: false; stage: PipelineStage; reason: string; code?: string };

const MAX_QUESTION_LENGTH = 2000;

/** 终端日志（PRD 6.2 三屏演示：左屏展示生成代码与拦截过程；[斥候] 前缀对齐 [城门]/[瓮城]）。 */
const log = (...args: unknown[]) => console.log('[斥候]', ...args);

const PROVIDER_SOURCE_LABELS: Record<'ui' | 'env' | 'default', string> = {
  ui: 'UI 设置',
  env: '环境变量',
  default: '默认',
};

export async function runPipeline(rawQuestion: string, override?: LlmOverride): Promise<PipelineResult> {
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

  let lastFailure: { stage: PipelineStage; reason: string; code?: string } | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw: string;
    try {
      raw = await generateCode(
        SYSTEM_PROMPT,
        attempt === 1 ? buildUserPrompt(question) : buildRetryPrompt(question, lastFailure?.reason ?? ''),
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
        const { taskId } = signAndDeliver(code);
        log(`生成代码已通过审查，签名投递（taskId: ${taskId}）：`);
        console.log(code); // PRD 6.2 场景 1：外网终端打印生成代码
        return { ok: true, taskId, code }; // code 随响应回传：中间栏代码编辑器成功时也展示生成代码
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
  const last = lastFailure ?? { stage: 'llm' as PipelineStage, reason: '生成失败' };
  return { ok: false, stage: last.stage, reason: `${last.reason}（重试后仍未通过）`, code: last.code };
}
