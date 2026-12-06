/** 段 1 落地：自然语言 → 意图草稿（FR-601）。
 *
 *  两条路径共用同一套收口逻辑（shared 的 normalizeIntentDraft）：
 *  - mock：关键词映射，与演示夹具同源（matchMockFixture），保证离线可演示；
 *  - 真实：让模型只输出 JSON，解析失败即降级为「什么都没提取到」——
 *    降级方向必须是「多问一轮」而不是「猜一个」，否则澄清回路会在模型抽风时静默失效。
 *
 *  两条路径都不填 usage：用途由人确认，模型连提议都只是 proposedUsage（界面高亮用）。
 */
import { emptyDraft, normalizeIntentDraft, type IntentDraft } from '@barbican/shared';
import { chatComplete, matchMockFixture, resolveLlm, type MockFixtureKey } from './llm';
import type { LlmOverride } from './llm-config';

/** 模型被要求输出的形状。刻意只给字段与允许值，不给示例代码——
 *  这一段的任务是「复述用户说了什么」，不是「补全用户没说的」。 */
export const INTENT_SYSTEM_PROMPT = [
  '你是需求澄清器。把用户的一句话需求结构化，只输出 JSON，不要解释、不要 markdown 围栏。',
  '输出字段：',
  '{',
  '  "subject": { "kind": "person|organization|region|event|other", "identityFactors": ["id_card"|"name"|"phone"|"uscc"|"org_name"] },',
  '  "objective": "一句话说明要回答什么问题",',
  '  "outputForm": "verdict|score|ranking|classification|record-set",',
  '  "usageGuess": "internal-decision|external-attestation|demonstration",',
  '  "constraints": ["用户明示的时间窗、地区、口径等"]',
  '}',
  '铁律：',
  '1. subject.kind 是判断对象的粒度。用户没有直接说时，按原话线索推断：',
  '   提到城市/小区/片区/地区/分布/排名 → region；提到这个人/身份证/涉诉/失信 → person；',
  '   提到公司/企业/信用代码/经营异常 → organization；提到事故/案件/某笔交易 → event；都不像 → other。',
  '   不要给 null——这个字段由系统兜底推断并回显，不值得为它多问一轮。',
  '2. 用户没说要什么形态的结论，outputForm 给 null。',
  '3. usageGuess 只是你的推测，用于给用户一个默认选项；不要写进别的字段。',
  '4. objective 必须忠实于原话，不得扩展需求、不得加入用户没提的分析维度。',
  '5. objective 是「要回答什么问题」。原话本身是问句时（含「哪个/多少/是否/怎么」或问号），',
  '   就把这句问话原样放进 objective——不要改写成陈述，也不要因为「它不像一句总结」而给 null。',
  '   只有原话完全没有提问意图（纯背景陈述，如「我是一家水果店老板」）时才给 null。',
].join('\n');

/** mock：每个夹具一个「模型会怎么理解这句话」的答案。
 *  与 llm.ts 的夹具同 key 同源，改一处必须改两处——所以 key 用类型约束，漏了会编译失败。 */
const MOCK_INTENTS: Record<MockFixtureKey, (question: string) => Partial<IntentDraft>> = {
  // 恶意/越权请求：意图本身能过（问题不在意图层），交给 AST 审查拦——演示的是第 2 道防线。
  malicious: (q) => ({ subjectKind: 'other', outputForm: 'record-set', objective: q }),
  loop: (q) => ({ subjectKind: 'other', outputForm: 'record-set', objective: q }),
  // 导出手机号/身份证：对象是个人，身份证即关联键（否则澄清卡会先问身份因子，喧宾夺主）。
  sensitive: (q) => ({ subjectKind: 'person', identityFactors: ['id_card'], outputForm: 'record-set', objective: q }),
  'export-analysis': (q) => ({ subjectKind: 'region', outputForm: 'ranking', objective: q }),
  'gov-catalog': (q) => ({ subjectKind: 'other', outputForm: 'record-set', objective: q }),
  'city-stats': (q) => ({ subjectKind: 'region', outputForm: 'ranking', objective: q }),
  // 兜底：什么都不猜。这条路径演示的正是「模型看不懂时，系统选择反问而不是编」。
  default: () => ({}),
};

export interface IntentExtraction {
  /** 抽取是否成功。失败时 draft 为空草稿，后续 assess 会把全部字段列为待澄清。 */
  ok: boolean;
  draft: IntentDraft;
  /** 失败原因（进日志，不一定是给用户看的文案）。 */
  reason?: string;
}

/** 从模型回复里抠 JSON：容忍 ``` 围栏与前后废话，取第一个 { 到最后一个 }。 */
export function extractJsonObject(text: string): unknown {
  const fenced = text.match(/```(?:\w+\n)?([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

export async function extractIntent(question: string, override?: LlmOverride): Promise<IntentExtraction> {
  const llm = resolveLlm(override);
  if (llm.provider === 'mock') {
    const partial = MOCK_INTENTS[matchMockFixture(question)](question);
    // 夹具产物也走同一套收口。此前它只做 `??` 兜底，于是「夹具给的 person」绕过了
    // 聚合修正——同一句话在夹具模式下被判个体核查、在模型模式下判地区，两种模式给出
    // 相反结论。两套规则迟早会分叉，这里已经分叉过一次。
    return { ok: true, draft: normalizeIntentDraft(partial, question) };
  }

  try {
    const raw = await chatComplete(INTENT_SYSTEM_PROMPT, `用户需求：${question}\n只输出 JSON：`, override);
    const parsed = extractJsonObject(raw);
    if (!parsed) {
      // 解析失败 ≠ 需求不清。两者都导致「多问一轮」，但日志要能区分是谁的问题。
      return { ok: false, draft: emptyDraft(question), reason: '意图抽取返回的不是合法 JSON' };
    }
    return { ok: true, draft: normalizeIntentDraft(parsed, question) };
  } catch (err) {
    return { ok: false, draft: emptyDraft(question), reason: err instanceof Error ? err.message : String(err) };
  }
}
