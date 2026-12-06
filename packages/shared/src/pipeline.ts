/** 抽象流水线的中间表示（IR）：需求 → 意图规格 → 可行性裁决 → 算法规格 → 函数制品 → 服务实例。
 *
 *  设计前提：这个系统对外提供的不是数据，而是「跑在受保护环境里的函数」。数据要么公开、
 *  要么申请获得，都不归系统所有；唯一沉淀下来的是函数库。所以本文件描述的不是某个业务
 *  需求，而是「任意需求如何被固化成一份可调用制品」的通用契约。
 *
 *  每一段的产物都必须可序列化、可审阅、可版本化——模型自动生成的服务若要能被治理，审计
 *  对象只能是这些结构化的中间产物，而不是一段代码文本。
 *
 *  本文件仅类型与常量，无副作用（Node 侧与 Next 侧均可安全引用）。 */

// ───────────────────────────── 段 1：意图规格 ─────────────────────────────

/** 判断对象所属粒度。决定后续能否落库、用什么主键关联。 */
export const SUBJECT_KINDS = ['person', 'organization', 'region', 'event', 'other'] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];

/** 结论形态。verdict = 判定（有/无类），score = 打分，ranking = 排序，classification = 归类。 */
export const OUTPUT_FORMS = ['verdict', 'score', 'ranking', 'classification', 'record-set'] as const;
export type OutputForm = (typeof OUTPUT_FORMS)[number];

/** 用途。这是唯一无法由技术推导、必须由人确定的字段——它决定合规边界与责任归属。
 *  - internal-decision：内部风控/决策参考，需授权与留痕，结论不对外出证；
 *  - external-attestation：对外出具证明，法定出证主体受限，平台通常只能做前置筛查；
 *  - demonstration：架构演示，结论明确标注为演示产物。 */
export const USAGE_SCOPES = ['internal-decision', 'external-attestation', 'demonstration'] as const;
export type UsageScope = (typeof USAGE_SCOPES)[number];

/** 判断对象引用：粒度 + 可接受的身份因子（如 idCard + name），空表示无需个体标识。 */
export interface SubjectRef {
  kind: SubjectKind;
  /** 可接受的身份因子名，用于第 3 段校验数据是否具备关联主键。 */
  identityFactors: string[];
}

/** 段 1 产物：把自然语言需求结构化。字段缺失即视为需求未澄清，不得进入下一段。 */
export interface IntentSpec {
  id: string;
  /** 原始表述，留档用（用户原话，不作解析依据）。 */
  raw: string;
  subject: SubjectRef;
  /** subject.kind 的来源：model=模型抽取；inferred=模型未给，系统按原话线索推断。
   *  粒度直接决定合规边界（个人 → §1.4 硬拒），所以必须能回答「这个判定是谁做的」。 */
  subjectKindSource?: 'model' | 'inferred';
  /** 目标：要回答什么问题。允许自然语言，但必须可与 outputForm 对应。 */
  objective: string;
  outputForm: OutputForm;
  usage: UsageScope;
  /** usage 的来源：human=人明确指定；default=按部署方配置的策略取缺省值。
   *  必须与取值一起留档——否则事后看记录分不清「他选了出证」还是「没人选，系统按出证算的」，
   *  这两件事在责任归属上完全不同。 */
  usageSource?: 'human' | 'default';
  /** 缺省用途来自哪套策略（如 strict / balanced）。仅 usageSource='default' 时有值：
   *  策略是可改的配置，不记 id 就无法回答「当时按什么口径判的」。 */
  usagePolicyId?: string;
  /** outputForm 的来源：model=模型给出；inferred=模型未给，系统按目标推定。 */
  outputFormSource?: 'model' | 'inferred';
  /** 用户明示的约束（时间窗、地区、口径等）。 */
  constraints: string[];
}

// ───────────────────────────── 段 2：可行性裁决 ─────────────────────────────

/** 证据等级。primary 可单独支撑结论；corroborating 只能佐证或需配 primary；
 *  unusable 命中关键词但与目标无关（如民事判决被当成刑事证据）。 */
export const EVIDENCE_GRADES = ['primary', 'corroborating', 'unusable'] as const;
export type EvidenceGrade = (typeof EVIDENCE_GRADES)[number];

/** 数据开放类型：public 无条件开放；restricted 需申请，授权用途通常不含个人核查。 */
export const ACCESS_TYPES = ['public', 'restricted'] as const;
export type AccessType = (typeof ACCESS_TYPES)[number];

/** 单个数据源的评估结论。每条理由都要可回溯到字段或权限事实，不接受「模型觉得可用」。 */
export interface SourceAssessment {
  resourceName: string;
  grade: EvidenceGrade;
  /** 是否具备个体级主键（身份证号等）。无主键的资源再大也无法关联到人。 */
  hasIdentityKey: boolean;
  /** 是否具备结论字段（判决结果/罪名等）。 */
  hasOutcomeField: boolean;
  accessType: AccessType;
  estimatedRows: number | null;
  reasons: string[];
}

/** 四维价值分（0~1）。用分数替代「模型说有价値」，让人能拿分数决定要不要往下做。
 *  complianceRisk 越高越危险，与其余三项方向相反。 */
export interface ValueScores {
  /** 数据支撑度：有几个源能真正算出目标结论。 */
  dataSupport: number;
  /** 覆盖人群：能回答多大比例对象的同类问题。 */
  coverage: number;
  /** 输出可行动性：调用方拿到结论能做什么。 */
  actionability: number;
  /** 合规风险：受限数据用于个体判定、结论可能影响个人权益时升高。 */
  complianceRisk: number;
}

/** 阻断项。legal 类无法用工程手段解决，只能改用途或放弃。 */
export interface Blocker {
  kind: 'access' | 'identity' | 'outcome' | 'legal';
  detail: string;
  /** 涉及的资源名，便于定位。 */
  resourceName?: string;
}

/** 单个分析方案（PlanSet 的一项）。「这个方案能不能算出来」由字段证据组判定：
 *  组内任一字段命中即可，组间必须齐备——缺一组就说明该结论产不出来。
 *  这份声明是**数据**不是代码：以前它写在生成的 SQL 里，审阅者读不到、复现不了。 */
export interface PlanSpec {
  /** 方案名，如「区域进出口规模对比」。 */
  plan: string;
  /** 必需的字段证据组（组内 OR，组间 AND）。 */
  need: string[][];
  /** 这个方案能算出什么。 */
  out: string;
  /** 是否依赖时间趋势：需要高频更新数据支撑，年度/不定期数据不成立。 */
  trend?: boolean;
}

/** 一份方案集：领域关键词 + 方案清单。关键词只用于 resource_name 匹配
 *  （description 是长文本，偶发行业词会误命中，实测有养老机构因描述含「进出口」被拉进来）。 */
export interface PlanSet {
  keywords: string[];
  plans: PlanSpec[];
}

/** 逐方案评估结果。比「总判定」更有用的部分在这里：哪个方案能落地、最佳地区、缺哪组字段。 */
export interface PlanAssessment {
  plan: string;
  out: string;
  /** 可落地地区数 / 有资源地区数。 */
  landableRegions: number;
  regions: number;
  /** landableRegions / regions，分母为 0 时取 0。 */
  ratio: number;
  bestRegion: string | null;
  /** 字段命中最多的资源——「要先去取的那份数据」。 */
  coreResource: string | null;
  openType: string | null;
  updateFrequency: string | null;
  /** 缺口：缺哪组字段（取该组首个代表词）、趋势类方案缺高频更新数据。 */
  missing: string[];
  blockers: Blocker[];
}

/** 段 2 产物：这个需求「能不能做、值不值得做」。decision 为 infeasible 时不得进入段 3。 */
export interface FeasibilityVerdict {
  intentId: string;
  sources: SourceAssessment[];
  /** 覆盖率估计（0~1），由来源覆盖度与人群覆盖推算，须在 caveats 中说明算法。 */
  coverageRatio: number;
  /** 缺失的维度（如「无跨区域数据」「无时间窗字段」）。 */
  missing: string[];
  blockers: Blocker[];
  scores: ValueScores;
  /** `unknown` = 探针没跑成（服务不可用/超时），此时**不得**当成通过。
   *  与「空结果 columnsVerified=false」同一原则：不把「不知道」说成「可以」。 */
  decision: 'viable' | 'partial' | 'infeasible' | 'unknown';
  /** 逐方案评估（v2.0 新增）。 */
  plans?: PlanAssessment[];
  /** 裁决是否真的执行过。 */
  probed?: boolean;
  /** 未执行/部分执行的原因（如探针超时），供界面照实展示。 */
  probedNote?: string;
  /** 方案集被收口时的改动说明（截断、去重、缺说明兜底）。真实模型路径专属问题：
   *  它可能一次给 9 个方案、给重名方案、或忘写「能算出什么」。这些若静默修掉，
   *  用户会以为「我说的都评估过了」——所以每条改动都要跟着裁决回到界面。 */
  declarationNotes?: string[];
  /** 合规风险分是按哪个用途算出来的：human=人明确指定；default=按部署方策略取缺省。
   *  必须随裁决一起给出——缺省口径可能把风险分推到接近满分，不说明来源，读的人会以为
   *  「这份数据本身很危险」，而事实只是「没人说明用途，系统按假定口径算」。 */
  usageBasis?: 'human' | 'default';
  /** 实际用于计算合规风险的用途。裁决卡要指名道姓地说清「按哪一档算的」，
   *  只说「缺省口径」等于让人回澄清卡里找。 */
  usageScope?: UsageScope;
  /** 缺省用途来自哪套策略，仅 usageBasis='default' 时有值。 */
  usagePolicyId?: string;
}

// ───────────────────────────── 段 3：算法规格 ─────────────────────────────

/** 参数声明。除形态外还要能声明**取值范围**——只校验形态时，`topN: 999999` 是合法入参，
 *  函数只能自己在代码里兜底（`Math.min(n, 20)`），于是「契约说什么」和「代码做什么」再次分叉：
 *  审阅者看契约以为上限是开放的，实际被代码悄悄夹紧，调用方则以为它要的 999999 生效了。
 *
 *  约束关键词刻意对齐 JSON Schema（`minimum` / `maximum` / `enum` / `maxLength`），
 *  不另造一套词表：模型对这套词最熟，人也一眼能读懂。
 *  约束只在**声明了对应类型**时才有意义，错配（如给 string 写 minimum）属清单自相矛盾，
 *  由 `checkParamSpecs` 在准入期拒绝，不在执行期静默忽略。 */
export interface ParamSpec {
  name: string;
  type: 'string' | 'number' | 'boolean';
  required: boolean;
  description: string;
  /** 数值下界（含）。仅 `type='number'` 有效。 */
  minimum?: number;
  /** 数值上界（含）。仅 `type='number'` 有效，须 ≥ `minimum`。 */
  maximum?: number;
  /** 是否必须为整数。仅 `type='number'` 有效。 */
  integer?: boolean;
  /** 封闭取值集合。声明后集合外的值一律拒绝（`string` / `number` 适用，至多 20 项）。 */
  enum?: (string | number)[];
  /** 字符串长度上限（按 Unicode 码点计，中文按 1 个字符算）。仅 `type='string'` 有效。 */
  maxLength?: number;
}

export interface SchemaField {
  name: string;
  type: string;
  description: string;
}

/** 计算步骤。action 用动词短语，target 指向数据源或中间量，便于人审阅算法意图。 */
export interface AlgorithmStep {
  order: number;
  action: string;
  target?: string;
  note?: string;
}

/** 判定规则。when/then/else 用受控表述，basis 必须写清依据（口径、阈值来源）。 */
export interface DecisionRule {
  when: string;
  then: string;
  else?: string;
  basis: string;
}

/** 段 3 产物：与编程语言无关的算法规格。这是可被人审阅、可被法律审阅的那一层，
 *  第 4 段只是把它翻译成代码，不允许在此之外增加逻辑。 */
export interface AlgorithmSpec {
  id: string;
  intentId: string;
  inputs: ParamSpec[];
  steps: AlgorithmStep[];
  rules: DecisionRule[];
  outputSchema: SchemaField[];
  /** 边界声明。必须随每次调用返回，不得省略——漏检与不可及范围是责任边界的一部分。 */
  caveats: string[];
  /** 本版规格由哪一版改来（人编辑规格时由服务端写入上一版 id）。
   *  规格变更即版本变更：带这条链，事后能答「这一版是从哪一版改的、改了什么口径」，
   *  而不是只剩一份最新文本、无法判断是不是被静默替换过。 */
  revisedFrom?: string;
}

// ───────────────────────────── 段 4：函数制品 ─────────────────────────────

/** 制品形态。当前实现是跑在 QuickJS-WASM 宿主里的 JS 载荷——宿主本身是 Wasm，
 *  载荷不是。真正编译成 .wasm 需要 Rust/AssemblyScript 工具链，属后续阶段；
 *  此处用 artifactKind 如实标注，不用「wasm」粉饰。 */
export const ARTIFACT_KINDS = ['quickjs-wasm-payload', 'wat', 'wasm'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface ResourceLimits {
  maxMemoryBytes: number;
  maxExecMs: number;
  maxResultRows: number;
}

/** 确定性声明。函数要能进受保护环境执行，必须无时钟、无随机、无网络、无文件系统、
 *  无定时器——否则同一输入可能给出不同输出，无法审计也无法复算。 */
export interface DeterminismClaim {
  pure: boolean;
  noClock: boolean;
  noRandom: boolean;
  noNetwork: boolean;
  noFs: boolean;
  noTimer: boolean;
}

export interface ExportSignature {
  /** 导出名，当前约定为 default。 */
  name: string;
  outputShape: 'array' | 'object' | 'scalar';
}

/** 单条准入检查。id 稳定，便于跨版本比对「这条规则曾经拦下过什么」。 */
export interface AdmissionCheck {
  id: string;
  passed: boolean;
  detail: string;
}

export interface AdmissionResult {
  passed: boolean;
  checks: AdmissionCheck[];
  checkedAt: string;
}

/** 注册时提交的清单：由生成侧填写，准入器校验代码与清单是否自洽。 */
export interface FunctionManifest {
  name: string;
  version: string;
  /** 一句话说明它回答什么问题。 */
  summary: string;
  specId: string;
  inputs: ParamSpec[];
  outputSchema: SchemaField[];
  outputShape: ExportSignature['outputShape'];
  limits: ResourceLimits;
  caveats: string[];
}

/** 段 4 产物：可执行、可校验、可版本化的函数制品。codeHash 是远程证明的锚点——
 *  未来换成硬件 TEE 时，调用方用它对 enclave 内的代码做一致性校验。 */
export interface FunctionArtifact {
  id: string;
  specId: string;
  name: string;
  version: string;
  artifactKind: ArtifactKind;
  /** `sha256:<hex>`。 */
  codeHash: string;
  /** 当前阶段承载可执行代码本体；换成真 wasm 后此字段置空，改存模块引用。 */
  code: string;
  exports: ExportSignature;
  limits: ResourceLimits;
  determinism: DeterminismClaim;
  admission: AdmissionResult;
}

// ───────────────────────────── 段 5：服务实例 ─────────────────────────────

/** 证明模式。none 无证明（仅适合演示）；logical 软件级隔离与审计链；
 *  hardware 硬件 TEE 远程证明。 */
export const ATTESTATION_MODES = ['none', 'logical', 'hardware'] as const;
export type AttestationMode = (typeof ATTESTATION_MODES)[number];

export interface AttestationRef {
  mode: AttestationMode;
  /** 证明度量值（如 enclave 内代码哈希、运行时版本），mode 为 none 时为空。 */
  measurement?: string;
}

export interface Quota {
  requestsPerMinute: number;
  maxConcurrent: number;
}

export const SERVICE_STATUS = ['draft', 'active', 'retired'] as const;
export type ServiceStatus = (typeof SERVICE_STATUS)[number];

/** 段 5 产物：对外可调用的服务端点。调用方只看到 endpoint 与接口契约，
 *  看不到也不应看到任何数据。 */
export interface ServiceInstance {
  id: string;
  artifactId: string;
  endpoint: string;
  status: ServiceStatus;
  attestation: AttestationRef;
  quota: Quota;
  createdAt: string;
}

// ───────────────────────────── 准入策略常量 ─────────────────────────────

/** 危险全局：可越出沙箱边界、或绕过能力面直接触达宿主与外部世界。
 *  与斥候侧投递前静态审查共用同一份清单，避免两处漂移。 */
export const FORBIDDEN_GLOBALS: readonly string[] = [
  'process',
  'require',
  'eval',
  'Function',
  'Buffer',
  'globalThis',
  'fetch',
  'XMLHttpRequest',
];

/** 非确定源：同样的输入给出不同输出，无法复算、无法审计。 */
export const NONDETERMINISTIC_GLOBALS: readonly string[] = [
  'Date',
  'performance',
  'randomUUID',
  'getRandomValues',
];

/** 副作用 API：定时器与异步调度会让执行结果依赖调度时机。 */
export const SIDE_EFFECT_APIS: readonly string[] = [
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  'nextTick',
];

/** 流水线各段的硬上限。制品体积与资源上限在此统一，不散落在各域。 */
export const PIPELINE_LIMITS = {
  /** 制品代码体积上限（与城门投递上限同量级，避免注册超大载荷）。 */
  maxArtifactBytes: 64 * 1024,
  /** 准入默认资源上限：注册时不得超过以下值。 */
  maxMemoryBytes: 16 * 1024 * 1024,
  maxExecMs: 5_000,
  maxResultRows: 500,
  /** 每分钟请求配额默认值。 */
  defaultRequestsPerMinute: 60,
  defaultMaxConcurrent: 4,
} as const;
