/** 段 1（意图规格）与段 3（算法规格）的**落库前校验与反问生成**。
 *
 *  这两段与前后的关键差别：它们的输入来自模型（自然语言 → 结构化），而模型输出必须按
 *  不可信输入处理——不能 `as IntentSpec` 一句断言就往下走。所以本文件只做三件事：
 *  严格校验、判定缺什么、把缺的变成能问出口的问题。
 *
 *  `usage`（用途）不在本文件推断，也不允许模型填写：它决定合规边界与责任归属，只能由人确认。
 *  模型可以给 proposedUsage 供界面高亮，但绝不写入 usage——这条是 FR-601 的硬要求。
 *
 *  纯逻辑：无 LLM、无 IO、无副作用，可在客户端与测试里直接引用。 */

import {
  OUTPUT_FORMS,
  SUBJECT_KINDS,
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
  /** 用户原话，留档用，不参与解析。 */
  raw: string;
  /** 模型抽取；模型没给或与确定性推断冲突时由系统修正（见 inferSubjectKind）。 */
  subjectKind: SubjectKind | null;
  /** 上面那个粒度是谁定的：model=模型原值，inferred=系统推断（含修正模型的情形）。 */
  subjectKindSource?: 'model' | 'inferred';
  identityFactors: string[];
  objective: string | null;
  outputForm: OutputForm | null;
  /** 人工确认的用途。**模型永远不许写这里**。 */
  usage: UsageScope | null;
  /** 模型提议的用途：仅用于界面高亮，未确认前不生效。 */
  proposedUsage: UsageScope | null;
  constraints: string[];
}

export function emptyDraft(raw: string): IntentDraft {
  return {
    raw,
    subjectKind: null,
    identityFactors: [],
    objective: null,
    outputForm: null,
    usage: null,
    proposedUsage: null,
    constraints: [],
  };
}

/** 反问项。field 是稳定标识，前端据此把答案回填到对应字段。 */
export type ClarifyField = 'subjectKind' | 'identityFactors' | 'objective' | 'outputForm' | 'usage';

/** 字段 → 人话。用于「需先确认哪些事」这类摘要，避免把字段名直接抛给用户。 */
export const CLARIFY_FIELD_LABELS: Record<ClarifyField, string> = {
  subjectKind: '判断对象',
  identityFactors: '关联标识',
  objective: '要回答的问题',
  outputForm: '结论形态',
  usage: '用途',
};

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

const isSubjectKind = (v: unknown): v is SubjectKind =>
  typeof v === 'string' && (SUBJECT_KINDS as readonly string[]).includes(v);
const isOutputForm = (v: unknown): v is OutputForm =>
  typeof v === 'string' && (OUTPUT_FORMS as readonly string[]).includes(v);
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

/** 目标的最短长度：更短的话（「好吗」「嗯？」）承载不了目标，仍交给澄清。 */
const MIN_OBJECTIVE_CHARS = 6;

/** 提问特征。刻意收窄——「什么」这类过于宽泛的词不列入：
 *  误判的代价是 objective 填了一句不是目标的话，比 null 更糟（null 至少会触发反问）。 */
const QUESTION_HINT =
  /[?？]|哪[个些里儿种家块片条]|多少|多大|多远|多长|几[个家年天人]|怎么|如何|怎样|是否|能否|可否|能不能|可不可以|要不要|该不该|值不值|为什么|为何|吗\s*$/;

/** 从原话推出目标：原话本身是问句时，它就是要回答的问题。
 *
 *  只在模型漏抽时兜底。此前「我想在杭州开一家水果店，选哪个小区比较好」的目标被模型
 *  判成空，系统于是反问「用一句话说明这次要回答什么问题」——用户明明已经问了，
 *  这一轮纯属白耗，而且会让人以为系统没在听。
 *  这里只做「摘取」，不做「改写」：改写会引入用户没说的分析维度，
 *  而澄清卡的职责是问清没说的事，不是替人重写需求。
 *  陈述式需求（「我想开一家水果店」）不兜底——它确实还没说要回答什么。 */
export function inferObjective(raw: string): string | null {
  const t = raw.trim();
  if (t.length < MIN_OBJECTIVE_CHARS) return null;
  if (!QUESTION_HINT.test(t)) return null;
  return t.slice(0, 300);
}

/** 主体线索。顺序即优先级，**刻意往严判**：把聚合问题误判成个体，最多多一道确认；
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

/** 把模型返回的 JSON（unknown）收成草稿。
 *  两处刻意保守：不认识的值一律丢弃（不猜最近似项）；usage 只进 proposedUsage。
 *  objective 例外：模型漏抽时从原话摘取（见 inferObjective）——它是用户自己说的话，
 *  不是系统猜的，摘取不违反「不替用户补默认值」。 */
export function normalizeIntentDraft(raw: unknown, question: string): IntentDraft {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const subject = (src.subject && typeof src.subject === 'object' ? src.subject : {}) as Record<string, unknown>;
  const givenKind = isSubjectKind(subject.kind) ? subject.kind : isSubjectKind(src.subjectKind) ? src.subjectKind : null;
  const outputFormRaw = src.outputForm ?? src.output_form;
  const usageRaw = src.usage ?? src.usageGuess ?? src.usage_guess;
  const objective = cleanString(src.objective, 300) ?? inferObjective(question);
  const givenFactors = cleanStringList(subject.identityFactors ?? src.identityFactors, 6, 40);
  const inferredKind = inferSubjectKind(question, objective);
  // 粒度以推断为准：模型判 person、原话却是「统计各城市…」时，按个体拒掉等于误伤；
  // 反向也要挡——模型判 region、原话却有单体线索（「这个城市里张三的涉诉」）时按 person 算。
  // 模型的判断只在推断拿不准（other）时作为参考，不能让它在两个方向上取代确定性规则。
  const subjectKind: SubjectKind =
    inferredKind === 'person' ? 'person' : givenKind === 'person' ? inferredKind : (givenKind ?? inferredKind);
  return {
    raw: question,
    // 粒度与目标都改为「模型给了就用、没给就推断」：这两个字段此前被当成必答项，
    // 结果是把「用户没说元话」当成「用户没说需求」，用问题拦住整条链路。
    subjectKind,
    subjectKindSource: givenKind === subjectKind ? 'model' : 'inferred',
    identityFactors: givenFactors.length ? givenFactors : inferIdentityFactors(question),
    objective,
    outputForm: isOutputForm(outputFormRaw) ? outputFormRaw : null,
    usage: null, // 铁律：模型不能替人决定用途
    proposedUsage: isUsageScope(usageRaw) ? usageRaw : null,
    constraints: cleanStringList(src.constraints),
  };
}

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

/** 判定草稿是否已澄清，并把缺的变成问题。
 *
 *  **只问一件事：要回答什么。** 粒度与形态都是技术判断，由系统推断并回显；
 *  用途取决于策略——设了缺省就不问（自报来源），没设缺省就必须问。
 *
 *  这里曾经问「这次判断的对象是什么粒度？」，那是错的。用户说「选哪个小区」
 *  已经表达了地区粒度，只是没说「我要按地区分析」这句元话；再让他从
 *  「个人/企业/地区/事件/其他」里挑一个，等于要求他用系统的内部字段重述需求。
 *  判断标准不是「这个问题重不重要」，而是「它能不能从原话推出来」——
 *  推得出来的事，不该拿来拦住整条链路。 */
export function assessIntent(draft: IntentDraft, policy: IntentPolicy = FALLBACK_INTENT_POLICY): IntentAssessment {
  // 粒度由原话推断后再判合规：以「草稿里没这个字段」为由跳过 §1.4，等于留了一道后门。
  // 且取**更严**的一侧：模型判成地区、原话却有单体线索时（「这个城市里张三的涉诉」），
  // 不能因为模型松就放过。误伤一条聚合统计的代价，远小于放过一条个体核查。
  const inferredKind = inferSubjectKind(draft.raw, draft.objective);
  const kind: SubjectKind =
    draft.subjectKind === 'person' || inferredKind === 'person' ? 'person' : (draft.subjectKind ?? inferredKind);
  // 合规判定用生效用途：设了缺省时，个人对象在提问之前就该被拒——
  // 若等到人「确认用途」才判，系统会先陪他走完一轮问答再拒绝，多此一举且误导。
  // 没设缺省时无从判定，必须先问出用途再判。
  const effectiveUsage = draft.usage ?? policy.defaultUsage;
  const rejection = effectiveUsage ? checkIntentCompliance({ subjectKind: kind, usage: effectiveUsage }) : null;
  if (rejection) return { complete: false, questions: [], rejection };

  const questions: ClarifyQuestion[] = [];

  if (!draft.objective) {
    questions.push({
      field: 'objective',
      ask: '用一句话说明这次要回答什么问题？',
      why: '目标不清就无法判断数据够不够用，也无法在事后核对结论是否越界。',
    });
  }

  // outputForm 不再提问：那是技术判断（由 inferOutputForm 推定并标注来源），
  // 让用户先选「排名还是判定」等于把需求分析推回给他。
  //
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
 *  在意图层猜一个相近值，等于替用户改需求。 */
export function applyClarifyAnswers(
  draft: IntentDraft,
  answers: ClarifyAnswer[],
): { ok: true; draft: IntentDraft } | { ok: false; reason: string } {
  const next: IntentDraft = { ...draft, identityFactors: [...draft.identityFactors], constraints: [...draft.constraints] };
  for (const ans of answers) {
    const first = ans.values.find((v) => typeof v === 'string' && v.trim() !== '')?.trim();
    switch (ans.field) {
      case 'subjectKind':
        if (!isSubjectKind(first)) return { ok: false, reason: `subjectKind 取值非法：${String(first)}` };
        if (next.subjectKind !== first) next.identityFactors = []; // 换粒度后旧因子不再适用
        next.subjectKind = first;
        break;
      case 'identityFactors':
        next.identityFactors = ans.values.map((v) => String(v).trim()).filter((v) => v !== '').slice(0, 6);
        break;
      case 'objective': {
        const obj = cleanString(first, 300);
        if (!obj) return { ok: false, reason: 'objective 不能为空' };
        next.objective = obj;
        break;
      }
      case 'outputForm':
        if (!isOutputForm(first)) return { ok: false, reason: `outputForm 取值非法：${String(first)}` };
        next.outputForm = first;
        break;
      case 'usage':
        // 只有走到这里（人明确作答）才允许写入 usage。
        if (!isUsageScope(first)) return { ok: false, reason: `usage 取值非法：${String(first)}` };
        next.usage = first;
        break;
      default:
        return { ok: false, reason: `未知的待澄清字段：${String((ans as { field?: unknown }).field)}` };
    }
  }
  return { ok: true, draft: next };
}

/** 草稿 → 正式意图规格。
 *  硬性字段（对象粒度、目标、用途）缺了就是调用方的错，抛错而不是静默补——那会制造「已澄清」的假象。
 *  用途可由策略缺省，但**必须留下来源标记**：事后被追问「谁定的用途」，答不上来就等于默认值黑箱。 */
export function toIntentSpec(draft: IntentDraft, id: string, policy: IntentPolicy = FALLBACK_INTENT_POLICY): IntentSpec {
  const usage = draft.usage ?? policy.defaultUsage;
  // 粒度不再有「缺」这个状态：推得出来就用，推不出来落 other。它缺席过一回，
  // 结果是拿一道无意义的选择题拦住整条链路。
  const kind = draft.subjectKind ?? inferSubjectKind(draft.raw, draft.objective);
  if (!draft.objective || !usage) {
    throw new Error('意图未澄清，不得转为 IntentSpec');
  }
  return {
    id,
    raw: draft.raw,
    subject: { kind, identityFactors: draft.identityFactors },
    subjectKindSource: draft.subjectKindSource ?? (draft.subjectKind ? 'model' : 'inferred'),
    objective: draft.objective,
    outputForm: draft.outputForm ?? inferOutputForm(draft),
    outputFormSource: draft.outputForm ? 'model' : 'inferred',
    usage,
    usageSource: draft.usage ? 'human' : 'default',
    usagePolicyId: draft.usage ? undefined : policy.id,
    constraints: draft.constraints,
  };
}

/** 一句话复述意图，供界面回显「系统理解成了什么」。
 *  用户看不到这句复述就没法发现理解偏差，反问也就只是走形式。 */
export function describeIntent(intent: IntentSpec): string {
  const subject = SUBJECT_KIND_LABELS[intent.subject.kind].label;
  const form = OUTPUT_FORM_LABELS[intent.outputForm].label;
  const usage = USAGE_SCOPE_LABELS[intent.usage].label;
  // 缺省值必须自报来源：不说明会让人误以为系统认定他要出证。策略 id 一并带上，
  // 因为缺省值随配置变，只写「默认」答不出「按哪套策略的默认」。
  const usageNote =
    intent.usageSource === 'default' ? `（未指定，按策略 ${intent.usagePolicyId ?? 'unknown'} 取缺省）` : '';
  const formNote = intent.outputFormSource === 'inferred' ? '（系统推定）' : '';
  // 粒度是推定来的就必须说：它决定合规边界，人看到「对象：地区（系统推定）」才知道可以纠正。
  const kindNote = intent.subjectKindSource === 'inferred' ? '（系统推定）' : '';
  const factors = intent.subject.identityFactors.length ? `（标识：${intent.subject.identityFactors.join(' / ')}）` : '';
  return `对象：${subject}${kindNote}${factors} ｜ 结论：${form}${formNote} ｜ 用途：${usage}${usageNote} ｜ 目标：${intent.objective}`;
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
