/** 段 1（意图）与段 3（算法规格）的**落库前判定与校验**。
 *
 *  段 1 曾经是一次模型抽取：让模型读原话、输出 subjectKind / objective / constraints，
 *  再按「不可信输入」收口。那套抽取被整个删掉了，理由不是「模型不准」，而是它**什么都没决定**：
 *  粒度由 inferSubjectKind 定、目标就是原话本身、身份因子由 inferIdentityFactors 抽，
 *  模型给出的每一项要么被确定性规则覆盖，要么没有任何人读。
 *  留着它的代价是实打实的：一次多余的模型往返、一份要跟夹具同步的提示词，
 *  以及「同一句话在夹具模式与模型模式下判定不同」——这个 bug 已经发生过一次。
 *
 *  现在段 1 是纯函数：同一句话永远得到同一个意图，与模型无关、与线上/离线的模式无关。
 *  「用对话框确认需求」仍然保留，但只在**确实推不出来**的地方出现（见 assessIntent）。
 *
 *  `usage`（用途）不允许推断：它决定合规边界与责任归属，只能由人给或由部署方策略给。
 *
 *  纯逻辑：无 LLM、无 IO、无副作用，可在客户端与测试里直接引用。 */

import {
  USAGE_SCOPES,
  type AlgorithmSpec,
  type IntentSpec,
  type OutputForm,
  type ParamSpec,
  type SchemaField,
  type SubjectKind,
  type UsageScope,
} from './pipeline.js';
import { checkParamSpecs, describeParamConstraints, formatIssues } from './contract.js';

// ───────────────────────────── 标签（界面与反问共用） ─────────────────────────────

export const SUBJECT_KIND_LABELS: Record<SubjectKind, { label: string; hint: string }> = {
  person: { label: '个人', hint: '针对某个具体自然人的判断' },
  organization: { label: '企业 / 机构', hint: '针对某个法人或组织主体' },
  region: { label: '地区 / 行业', hint: '聚合层面，不落到具体主体' },
  event: { label: '事件', hint: '如某次事故、某笔交易' },
  other: { label: '其他', hint: '无法归入上述任一粒度' },
};

export const OUTPUT_FORM_LABELS: Record<OutputForm, { label: string; hint: string }> = {
  verdict: { label: '判定', hint: '回答「有 / 没有」「是 / 否」' },
  score: { label: '打分', hint: '给出分值或风险等级' },
  ranking: { label: '排序 / 对比', hint: '给出位次或横向比较' },
  classification: { label: '归类', hint: '把对象分到若干类别' },
  'record-set': { label: '明细清单', hint: '列出符合条件的记录' },
};

export const USAGE_SCOPE_LABELS: Record<UsageScope, { label: string; hint: string }> = {
  'internal-decision': { label: '内部决策参考', hint: '需授权与留痕，结论不对外出证' },
  'external-attestation': { label: '对外出证', hint: '法定出证主体受限，平台通常只能做前置筛查' },
  demonstration: { label: '架构演示', hint: '结论须标注为演示产物' },
};

// ───────────────────────────── 段 1：意图草稿 ─────────────────────────────

/** 段 1 的**未完成态**。与 IntentSpec 并列而非复用，是为了让「缺字段」在类型上可见：
 *  IntentSpec 的字段非空即代表已澄清，任何空值都只能存在于草稿里。 */
export interface IntentDraft {
  /** 用户原话。目标就是它本身——不再让模型改写，也不再单独抽一句「目标」。 */
  raw: string;
  /** 按原话线索推断的粒度（见 inferSubjectKind）。不设 null：推不出就落 other。 */
  subjectKind: SubjectKind;
  identityFactors: string[];
  /** 要回答什么问题。**就是原话**：用户开口问的那句，本身就是要回答的问题。 */
  objective: string;
  /** 人工确认或策略缺省的用途。这是草稿里唯一可能缺的字段。 */
  usage: UsageScope | null;
}

/** 原话 → 草稿。没有模型调用。
 *
 *  意图的每一项都能从原话确定性推出（粒度、标识、目标），再问一次模型只会引入
 *  「同一句话两个答案」的分叉——夹具模式判个体、模型模式判地区，这个 bug 真的发生过。
 *  确定性不是保守，是让同一份输入在任何时候都过同一道闸。 */
export function buildIntentDraft(question: string): IntentDraft {
  const raw = question.trim();
  return {
    raw,
    subjectKind: inferSubjectKind(raw),
    identityFactors: inferIdentityFactors(raw),
    objective: raw,
    usage: null,
  };
}

/** 反问项。只剩用途一项：其余字段都是推断产物，问了也问不出更好的答案——
 *  用户不会比系统更清楚「你要按地区还是按个人分析」，但用途只有他知道。 */
export type ClarifyField = 'usage';

export interface ClarifyOption {
  value: string;
  label: string;
  hint?: string;
}

export interface ClarifyQuestion {
  field: ClarifyField;
  ask: string;
  /** 为什么要问。不是客套话——不给理由的反问会让人随便点一个，等于没确认。 */
  why: string;
  /** 供选择的候选项；不给则要求自由输入。 */
  options?: ClarifyOption[];
}

export interface ClarifyAnswer {
  field: ClarifyField;
  /** 单值字段取第一个；identityFactors 取全部。 */
  values: string[];
}

export interface ComplianceRejection {
  rule: string;
  detail: string;
}

export interface IntentAssessment {
  complete: boolean;
  /** 需要人回答的问题，按「先定对象、后定用途」排序。 */
  questions: ClarifyQuestion[];
  /** 命中 §1.4 能力边界时给出，此时 questions 为空——拒绝不靠继续提问解决。 */
  rejection: ComplianceRejection | null;
}

const isUsageScope = (v: unknown): v is UsageScope =>
  typeof v === 'string' && (USAGE_SCOPES as readonly string[]).includes(v);

const cleanString = (v: unknown, max = 400): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t.slice(0, max);
};

const cleanStringList = (v: unknown, maxItems = 12, maxLen = 160): string[] => {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.trim().slice(0, maxLen))
    .filter((x) => x !== '')
    .slice(0, maxItems);
};

/** 主体线索。顺序即优先级，**刻意往严判**：把聚合问题误判成个体，最多多拒一次；
 *  把个体误判成聚合，则会放过一条个体核查——那是绕开 §1.4。
 *  「手机号」「个人征信」这类词不收：它们在聚合语境里同样常见（「各城市手机号覆盖率」），
 *  收进来会把正常的数据统计判成个体核查。只收真正指向单个主体的表述。 */
const PERSON_HINTS = /身份证|姓名|这个人|该人|某人|本人|涉诉|犯罪记录|违法记录|行政处罚|失信被执行人/;
const ORG_HINTS = /企业|公司|法人|统一社会信用代码|营业执照|这家店|这家公司|该企业|经营异常/;
const REGION_HINTS = /城市|地区|省份|省会|小区|片区|商圈|街道|园区|区域|地方|哪里|哪儿|分布|排名|对比|全国|各省|市场/;
const EVENT_HINTS = /事故|事件|案件|某次|这笔|该笔/;

/** 聚合信号：出现这些词说明要的是统计口径，不是对某个主体的判定。
 *  「统计各城市个人征信查询次数」提到个人相关字段，但它是地区级分析——
 *  这类需求被判成个体核查，等于把正常的数据统计挡在门外。 */
const AGGREGATE_HINTS = /统计|分布|排名|对比|覆盖率|占比|趋势|总量|平均|汇总|各(城市|省|地区|行业|地市)/;
/** 单数指代：出现它就不是聚合，即便同时有聚合词（「张三有多少次涉诉」）。 */
const SINGULAR_HINTS = /这个人|该人|某人|本人|该企业|这家公司|这家店/;
/** 名单类：要的是逐条主体，本质是个体信息的集合，不能被聚合词压倒。 */
const LIST_HINTS = /哪些人|哪些个人|名单|清单|明细/;

/** 身份因子线索：只用于把「要申请什么键」写进规格，不参与任何判定。
 *  此前它被当成必答项追问，但追问并不改变结果——只有需要指认单个主体时才真的用得上。 */
const FACTOR_HINTS: Array<[RegExp, string]> = [
  [/身份证/, 'id_card'],
  [/手机号|手机|电话/, 'phone'],
  [/统一社会信用代码|信用代码/, 'uscc'],
  [/营业执照|企业名称|公司名/, 'org_name'],
  [/姓名/, 'name'],
];

/** 从原话推出判断对象粒度。
 *
 *  这件事被做成反问项是错的：用户说「选哪个小区」，已经表达了地区粒度，只是没说
 *  「我要按地区分析」这句元话。把「缺少一句元话」当成「缺少意图」，等于要求用户
 *  用系统的内部字段重述自己的需求——那是把需求分析推回给他。
 *  所以这里改为推断，永不返回 null：推不出时落到 `other`（最宽松的合法取值，
 *  既不触发 §1.4，也不要求身份因子），而不是拿一个问题拦住整条链路。
 *  推断结果会随 IntentSpec 回显，人看得到、也能发现偏差。
 *
 *  聚合压倒个体是这条规则的关键：提到「涉诉」「个人征信」不等于要判某个人。
 *  判据是**有没有单数指代、有没有名单诉求**——「统计各城市涉诉数量」是地区级分析，
 *  「查张三的涉诉记录」才是个体核查。 */
export function inferSubjectKind(raw: string, objective?: string | null): SubjectKind {
  const text = `${raw} ${objective ?? ''}`;
  const personish = PERSON_HINTS.test(text);
  const aggregate = AGGREGATE_HINTS.test(text) && !SINGULAR_HINTS.test(text) && !LIST_HINTS.test(text);
  if (personish) {
    if (!aggregate) return 'person';
    // 聚合语境下即便提到个体字段也不按个体判；但「哪些企业」仍要落到组织。
    return /企业|公司|法人/.test(text) ? 'organization' : 'region';
  }
  if (ORG_HINTS.test(text)) return 'organization';
  if (REGION_HINTS.test(text)) return 'region';
  if (EVENT_HINTS.test(text)) return 'event';
  return 'other';
}

/** 从原话抽取身份因子：只在模型没给时补。缺了不阻塞——它不参与判定，
 *  只决定规格里那句「需要哪个键才能落到个体」。 */
export function inferIdentityFactors(raw: string): string[] {
  const out: string[] = [];
  for (const [re, value] of FACTOR_HINTS) {
    if (re.test(raw) && !out.includes(value)) out.push(value);
  }
  return out;
}

/** 约束字段的收窄：只接受有限数。模型常把范围写成字符串（"1-20"），这种写法不猜，
 *  直接当未提供——猜错的区间会在执行期拦掉本该通过的调用，比没有区间更糟。 */
const cleanNumber = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** 合规硬拒（§1.4 能力边界）：对外出证 + 个体对象 = 个体核查出证，直接不做。
 *  这条在可行性裁决之前判定——它是「不做」，不是「做不了」，不能被数据条件推翻。 */
export function checkIntentCompliance(draft: Pick<IntentDraft, 'subjectKind' | 'usage'>): ComplianceRejection | null {
  if (draft.usage === 'external-attestation' && draft.subjectKind === 'person') {
    return {
      rule: '§1.4 不做出证',
      detail:
        '对外出证针对个人时属于个体核查出证（如无犯罪记录证明），法定出证主体另有其人，平台不做，也不以「内部使用」为名绕道。请改为内部决策参考，或提供由有权机关出具的结论再由本系统做数据侧佐证。',
    };
  }
  return null;
}

/** 意图策略：决定「用途没指定时怎么办」。
 *
 *  这里刻意不写死一个默认值。默认用途决定的是合规边界与责任归属——它属于部署方的
 *  风险判断，不是代码该替部署方做的决定。写死在代码里只有两种结果：要么系统替人把
 *  风险调低了（默认内部决策，人拿去出证时记录上写着「内部决策」），要么把「个人对象
 *  一律不做」硬编进产品（默认对外出证 + §1.4 硬拒）。两者都不该由这一段代码单方面决定。
 *
 *  故本文件只提供**可选项**与**判定规则**，选哪一套由调用方注入（见 scout/lib/intent-policy.ts）。
 *  无论选哪套，「来源必须自报」不变：`usageSource` 让事后能分清「他选的」与「按策略默认的」。 */
export interface IntentPolicy {
  /** 稳定标识，写进记录，事后可查「当时按哪套策略判的」。 */
  id: string;
  /** 未指定用途时采用的缺省口径；`null` = 不设缺省，每次都问人。 */
  defaultUsage: UsageScope | null;
  /** 人话说明，界面与留痕共用。 */
  label: string;
}

/** 最严：未指定时按「对外出证」评估。代价是个人对象直接撞 §1.4 硬拒。 */
export const STRICT_INTENT_POLICY: IntentPolicy = {
  id: 'strict',
  defaultUsage: 'external-attestation',
  label: '最严口径（未指定时按对外出证评估）',
};

/** 常规：未指定时按「内部决策参考」评估，个人 + 出证仍由人显式选择才触发硬拒。 */
export const BALANCED_INTENT_POLICY: IntentPolicy = {
  id: 'balanced',
  defaultUsage: 'internal-decision',
  label: '常规口径（未指定时按内部决策参考评估）',
};

/** 逐次确认：不设缺省，用途每次都问人。最保守的是「不替人决定」，而不是「替人决定从严」。 */
export const ASK_USAGE_POLICY: IntentPolicy = {
  id: 'ask',
  defaultUsage: null,
  label: '逐次确认（用途每次由人指定）',
};

/** 代码里的缺省策略。**不是最终生效值**——生效值由部署方配置注入；未配置时才落到这里。 */
export const FALLBACK_INTENT_POLICY: IntentPolicy = STRICT_INTENT_POLICY;

/** 结论形态：模型没给时由系统推定。形态是技术判断（数据怎么组装），不是用户意图，
 *  不该反过来问用户「你要排名还是判定」。推错代价低——结果页一眼能看出是名单还是排名，
 *  而每轮多问一道选择题的代价是所有人每轮都要多付一次。 */
export function inferOutputForm(draft: Pick<IntentDraft, 'objective' | 'subjectKind'>): OutputForm {
  const obj = draft.objective ?? '';
  // 判定类：问「是否/有没有/能不能」要的是结论，不是排序。
  if (/是否|有无|有没有|能否|是不是|合规吗|达标|违法/.test(obj)) return 'verdict';
  // 分类类：问「属于哪类/分级/归类」。
  if (/哪一类|归为|分级|分类|等级/.test(obj)) return 'classification';
  // 明细类：问「哪些/名单/清单」要的是逐条记录，而非聚合排名。
  if (/哪些|名单|清单|列表|明细/.test(obj)) return 'record-set';
  // 默认：这类需求（哪个地方/多少/对比）绝大多数要的是排序结论。
  return 'ranking';
}

/** 判定草稿能不能进下一段；不能时给出**唯一还需要人回答**的那个问题。
 *
 *  草稿里只有两样东西可能「只有人知道」：粒度与用途。粒度已由推断给出、目标就是原话，
 *  所以这里最多只剩一问：用途，且只在部署方策略明确「不设缺省」时问（ask 档）。
 *  其余情形一律放行——澄清卡不是流程装饰，开口问的时候必须有推不出来的东西。
 *
 *  这里曾经问过「这次判断的对象是什么粒度？」，那是错的：用户说「选哪个小区」
 *  已经表达了地区粒度，再让他从「个人/企业/地区/事件/其他」里挑一个，等于要求他
 *  用系统的内部字段重述需求。判断标准不是「这个问题重不重要」，而是「它能不能从原话推出来」。 */
export function assessIntent(draft: IntentDraft, policy: IntentPolicy = FALLBACK_INTENT_POLICY): IntentAssessment {
  // 合规判定重算一次推断并取**更严**的一侧：草稿的粒度可能被人换措辞重问过，
  // 而原话里若有单体线索（「这个城市里张三的涉诉」），不能因为草稿写着「地区」就放过。
  const inferredKind = inferSubjectKind(draft.raw, draft.objective);
  const kind: SubjectKind = draft.subjectKind === 'person' || inferredKind === 'person' ? 'person' : draft.subjectKind;
  // 合规判定用生效用途：设了缺省时，个人对象在提问之前就该被拒——
  // 若等到人「确认用途」才判，系统会先陪他走完一轮问答再拒绝，多此一举且误导。
  // 没设缺省时无从判定，必须先问出用途再判。
  const effectiveUsage = draft.usage ?? policy.defaultUsage;
  const rejection = effectiveUsage ? checkIntentCompliance({ subjectKind: kind, usage: effectiveUsage }) : null;
  if (rejection) return { complete: false, questions: [], rejection };

  const questions: ClarifyQuestion[] = [];

  // usage 只在「策略没给缺省」时问：既然部署方选择不设缺省，就必须由人逐次指定，
  // 不能由代码临时猜一个补上——那等于绕过策略。
  if (!draft.usage && policy.defaultUsage === null) {
    questions.push({
      field: 'usage',
      ask: '这份结论的用途是什么？',
      why: '当前策略不设缺省用途，必须由你指定：它决定合规边界与责任归属，系统不替你决定，也不能由模型推断。',
      options: USAGE_SCOPES.map((u) => ({ value: u, label: USAGE_SCOPE_LABELS[u].label, hint: USAGE_SCOPE_LABELS[u].hint })),
    });
  }

  return { complete: questions.length === 0, questions, rejection };
}

/** 把人的回答回填进草稿。取值非法即报错，不做最近似匹配——
 *  在意图层猜一个相近值，等于替用户改需求。
 *  **只接受 usage**：其余字段都是推断产物，客户端改它不会生效——而「界面显示 A、
 *  实际按 B 判」比直接拒绝更糟，所以宁可报错，也不假装收下。 */
export function applyClarifyAnswers(
  draft: IntentDraft,
  answers: ClarifyAnswer[],
): { ok: true; draft: IntentDraft } | { ok: false; reason: string } {
  const next: IntentDraft = { ...draft };
  for (const ans of answers) {
    const first = ans.values.find((v) => typeof v === 'string' && v.trim() !== '')?.trim();
    if (ans.field !== 'usage') {
      return { ok: false, reason: `该字段不再由人指定：${String((ans as { field?: unknown }).field)}` };
    }
    // 只有走到这里（人明确作答）才允许写入 usage。
    if (!isUsageScope(first)) return { ok: false, reason: `usage 取值非法：${String(first)}` };
    next.usage = first;
  }
  return { ok: true, draft: next };
}

/** 草稿 → 正式意图规格。
 *  用途可由策略缺省，但**必须留下来源标记**：事后被追问「谁定的用途」，答不上来就等于默认值黑箱。 */
export function toIntentSpec(draft: IntentDraft, id: string, policy: IntentPolicy = FALLBACK_INTENT_POLICY): IntentSpec {
  const usage = draft.usage ?? policy.defaultUsage;
  if (!usage) {
    throw new Error('意图未澄清（用途未定），不得转为 IntentSpec');
  }
  const inferredKind = inferSubjectKind(draft.raw, draft.objective);
  const kind: SubjectKind = draft.subjectKind === 'person' || inferredKind === 'person' ? 'person' : draft.subjectKind;
  return {
    id,
    raw: draft.raw,
    subject: { kind, identityFactors: draft.identityFactors },
    objective: draft.objective,
    outputForm: inferOutputForm({ objective: draft.objective, subjectKind: kind }),
    usage,
    usageSource: draft.usage ? 'human' : 'default',
    usagePolicyId: draft.usage ? undefined : policy.id,
  };
}

/** 一句话复述意图，供界面回显「系统理解成了什么」。
 *  用户看不到这句复述就没法发现理解偏差——尤其粒度与形态都是推断来的。 */
export function describeIntent(intent: IntentSpec): string {
  const subject = SUBJECT_KIND_LABELS[intent.subject.kind].label;
  const form = OUTPUT_FORM_LABELS[intent.outputForm].label;
  const usage = USAGE_SCOPE_LABELS[intent.usage].label;
  // 缺省值必须自报来源：不说明会让人误以为系统认定他要出证。策略 id 一并带上，
  // 因为缺省值随配置变，只写「默认」答不出「按哪套策略的默认」。
  const usageNote =
    intent.usageSource === 'default' ? `（未指定，按策略 ${intent.usagePolicyId ?? 'unknown'} 取缺省）` : '';
  const factors = intent.subject.identityFactors.length ? `（标识：${intent.subject.identityFactors.join(' / ')}）` : '';
  return `对象：${subject}（按原话推断）${factors} ｜ 结论：${form}（按目标推定） ｜ 用途：${usage}${usageNote} ｜ 目标：${intent.objective}`;
}

// ───────────────────────────── 段 3：算法规格校验 ─────────────────────────────

/** 规格来自模型，同样按不可信输入处理。
 *  caveats 故意要求非空：边界声明缺失时，调用方会把「没查到」当成「不存在」，
 *  这是这类系统最常见也最致命的一种误读。 */
export function normalizeAlgorithmSpec(
  raw: unknown,
  expect: { id: string; intentId: string },
): { ok: true; spec: AlgorithmSpec } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: '算法规格须为对象' };
  const src = raw as Record<string, unknown>;

  const inputsRaw = Array.isArray(src.inputs) ? src.inputs : [];
  const inputs: ParamSpec[] = [];
  for (const item of inputsRaw.slice(0, 12)) {
    const p = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const name = cleanString(p.name, 60);
    const type = p.type;
    if (!name) return { ok: false, reason: 'inputs 中有参数缺少 name' };
    if (type !== 'string' && type !== 'number' && type !== 'boolean') {
      return { ok: false, reason: `参数 ${name} 的 type 非法（仅 string/number/boolean）` };
    }
    // 约束字段逐项收窄后交给 checkParamSpecs 统一判自洽：非法区间、类型错配（给 string
    // 写 minimum）都在这里被拒，而不是留到执行期静默失效。
    const enumRaw = Array.isArray(p.enum) ? p.enum : undefined;
    const enumValues = enumRaw?.filter(
      (v): v is string | number => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)),
    );
    const spec: ParamSpec = {
      name,
      type,
      required: p.required === true,
      description: cleanString(p.description, 200) ?? '',
    };
    const minimum = cleanNumber(p.minimum);
    const maximum = cleanNumber(p.maximum);
    const maxLength = cleanNumber(p.maxLength);
    if (minimum !== undefined) spec.minimum = minimum;
    if (maximum !== undefined) spec.maximum = maximum;
    if (maxLength !== undefined) spec.maxLength = maxLength;
    if (p.integer === true) spec.integer = true;
    if (enumValues && enumValues.length > 0) spec.enum = enumValues.slice(0, 20);
    inputs.push(spec);
  }
  // 声明自洽性单列一步：重复名、`minimum > maximum`、约束与类型错配，都是「清单看起来
  // 有约束、实际不会生效」的来源，必须当场拒。
  const specIssues = checkParamSpecs(inputs);
  if (specIssues.length > 0) {
    return { ok: false, reason: `参数声明自相矛盾：${formatIssues(specIssues)}` };
  }

  const stepsRaw = Array.isArray(src.steps) ? src.steps : [];
  const steps = stepsRaw
    .slice(0, 20)
    .map((item, i) => {
      const s = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        order: typeof s.order === 'number' && Number.isFinite(s.order) ? s.order : i + 1,
        action: cleanString(s.action, 200) ?? '',
        target: cleanString(s.target, 120) ?? undefined,
        note: cleanString(s.note, 240) ?? undefined,
      };
    })
    .filter((s) => s.action !== '')
    .sort((a, b) => a.order - b.order);
  if (steps.length === 0) return { ok: false, reason: 'steps 不能为空：没有计算步骤就没有可审的算法' };

  const rulesRaw = Array.isArray(src.rules) ? src.rules : [];
  const rules = rulesRaw.slice(0, 20).map((item) => {
    const r = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    return {
      when: cleanString(r.when, 200) ?? '',
      then: cleanString(r.then, 200) ?? '',
      else: cleanString(r.else, 200) ?? undefined,
      basis: cleanString(r.basis, 240) ?? '',
    };
  }).filter((r) => r.when !== '' && r.then !== '');

  const schemaRaw = Array.isArray(src.outputSchema) ? src.outputSchema : [];
  const outputSchema: SchemaField[] = schemaRaw.slice(0, 20).map((item) => {
    const f = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    return {
      name: cleanString(f.name, 60) ?? '',
      type: cleanString(f.type, 40) ?? 'unknown',
      description: cleanString(f.description, 200) ?? '',
    };
  }).filter((f) => f.name !== '');
  if (outputSchema.length === 0) return { ok: false, reason: 'outputSchema 不能为空：调用方必须知道拿到什么' };

  const caveats = cleanStringList(src.caveats, 10, 240);
  if (caveats.length === 0) {
    return { ok: false, reason: 'caveats 不能为空：漏检与不可及范围是责任边界，不能省略' };
  }

  return { ok: true, spec: { id: expect.id, intentId: expect.intentId, inputs, steps, rules, outputSchema, caveats } };
}

/** 人工编辑规格时允许的边界声明上限。与 normalizeAlgorithmSpec 内部同值，
 *  单独导出是因为编辑路径要先算「人写的 + 系统补的」有没有超，不能等被静默截断后才发现。 */
export const MAX_CAVEATS = 10;

/** 用途决定的强制边界声明：**只能由系统补写，人不能删**。
 *
 *  为什么要单列一条路径而不是混在 caveats 里：这几句不是内容，是责任边界——日后追责时
 *  「系统提示过不能这样用」就靠它。既然让人编辑规格，就必须防住「人为了清爽把提示删掉」，
 *  否则这个功能等于给责任边界开了一个一键删除口。
 *  与用途绑定（internal-decision + 个人 / demonstration / external-attestation）推理而来，
 *  不交给任何人填。 */
export function mandatoryUsageCaveats(intent: {
  usage: UsageScope;
  subject: { kind: SubjectKind };
}): string[] {
  const out: string[] = [];
  if (intent.usage === 'internal-decision' && intent.subject.kind === 'person') {
    out.push('结论涉及个人，仅限内部决策参考，不得作为对外证明或对个人权益处分的依据。');
  }
  if (intent.usage === 'demonstration') {
    out.push('本结论为架构演示产物，不得用于实际业务决策。');
  }
  if (intent.usage === 'external-attestation') {
    out.push(
      `对外出证用途需由法定出证主体复核；本系统只提供数据侧佐证（用途：${USAGE_SCOPE_LABELS[intent.usage].label}）。`,
    );
  }
  return out;
}

export interface SpecEditContext {
  /** 新版规格标识（由服务端发，沿用它就是「旧版本被静默替换」）。 */
  id: string;
  intentId: string;
  usage: UsageScope;
  subjectKind: SubjectKind;
  /** 上一版规格 id。写入 spec.revisedFrom，构成版本链。 */
  revisedFrom?: string;
}

/** 人工编辑规格的收口：结构校验 → 强制边界声明补回 → 版本溯源。
 *
 *  与「模型产出的规格」走同一套 normalize：编辑过的规格同样是不可信输入，人也会写错
 *  （空 steps、类型错配、minimum > maximum 都照样拒）。区别只有两处：
 *   1. 强制边界声明按用途补回，并把「补回了哪几条」如实返回——静默补回等于骗人
 *      「你的修改生效了」，实际系统又加回去，下次看到就以为是自己写的；
 *   2. 记 revisedFrom，让版本链可追。
 *
 *  这里不拒绝「人改 outputSchema」：契约本来就该由人定。但必须认清这道闸的边界——
 *  它防的是「代码交付与人声明的不一致」，防不了「人自己把契约改宽」。后者是权限下放，
 *  不是漏洞，靠 spec_source 留痕让事后能看出这一版契约是人定的。 */
export function applySpecEdit(
  raw: unknown,
  ctx: SpecEditContext,
): { ok: true; spec: AlgorithmSpec; restored: string[] } | { ok: false; reason: string } {
  const mandatory = mandatoryUsageCaveats({ usage: ctx.usage, subject: { kind: ctx.subjectKind } });
  // 先算条数再交给 normalize：cleanStringList 会静默 slice(0, 10)，等它截断完再补强制条目，
  // 结果是「人写的末尾几条被悄悄丢掉、系统条目还占位」——人被改了自己的规格却不知情。
  const rawCaveats = Array.isArray((raw as { caveats?: unknown } | null)?.caveats)
    ? ((raw as { caveats: unknown[] }).caveats.filter((c): c is string => typeof c === 'string' && c.trim() !== '').length)
    : 0;
  if (rawCaveats + mandatory.length > MAX_CAVEATS) {
    return {
      ok: false,
      reason: `边界声明最多 ${MAX_CAVEATS} 条：你写了 ${rawCaveats} 条，本用途必须由系统补写 ${mandatory.length} 条，请先精简`,
    };
  }

  const normalized = normalizeAlgorithmSpec(raw, { id: ctx.id, intentId: ctx.intentId });
  if (!normalized.ok) return normalized;

  // 与强制条目同文的先摘掉，再把强制条目整体前置：顺序确定，去重不靠「人有没有写对」。
  const key = (s: string): string => s.trim();
  const mandatoryKeys = new Set(mandatory.map(key));
  const kept = normalized.spec.caveats.filter((c) => !mandatoryKeys.has(key(c)));
  const restored = mandatory.filter((m) => !normalized.spec.caveats.some((c) => key(c) === key(m)));

  return {
    ok: true,
    spec: {
      ...normalized.spec,
      caveats: [...mandatory, ...kept],
      ...(ctx.revisedFrom ? { revisedFrom: ctx.revisedFrom } : {}),
    },
    restored,
  };
}

/** 规格 → 生成提示词中的一段。代码生成只允许翻译它，不允许增加逻辑。
 *  写成「已定事项」而非「参考信息」：语气决定模型是照着写还是自由发挥。 */
export function renderSpecForPrompt(spec: AlgorithmSpec): string {
  const lines = [
    '以下算法规格已由人确认，代码只允许逐条翻译它，不得增加、删减或改写规则：',
    `目标：${spec.steps.map((s) => s.action).join(' → ')}`,
    ...(spec.inputs.length
      ? [
          '入参（读 `params`，约束由执行侧强制，代码里不要重复夹紧）：',
          ...spec.inputs.map((p) => {
            const c = describeParamConstraints(p);
            return `  - ${p.name}（${p.type}${p.required ? '，必填' : '，可选'}）${c ? `：${c}` : ''}${p.description ? `；${p.description}` : ''}`;
          }),
        ]
      : []),
    '步骤：',
    ...spec.steps.map((s) => `  ${s.order}. ${s.action}${s.target ? `（对象：${s.target}）` : ''}`),
    ...(spec.rules.length
      ? ['判定规则：', ...spec.rules.map((r) => `  - 当 ${r.when} → ${r.then}${r.else ? `；否则 ${r.else}` : ''}（依据：${r.basis}）`)]
      : []),
    '输出列（必须与之一致）：',
    ...spec.outputSchema.map((f) => `  - ${f.name}（${f.type}）：${f.description}`),
    '边界声明（随结果返回，不得省略）：',
    ...spec.caveats.map((c) => `  - ${c}`),
  ];
  return lines.join('\n');
}
