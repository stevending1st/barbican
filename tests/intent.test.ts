// 段 1/段 3 单测：意图澄清闸与算法规格（FR-601/603）。
// 重点不在「能生成」，而在三处不变量：
//   ① 用途只能由人给，模型给的一律不生效；② 缺字段即反问，绝不替用户补默认值；
//   ③ 规格必须有 caveats——没有边界声明的规格会让调用方把「没查到」当成「不存在」。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
import {
  applyClarifyAnswers,
  ASK_USAGE_POLICY,
  assessIntent,
  BALANCED_INTENT_POLICY,
  describeIntent,
  emptyDraft,
  inferIdentityFactors,
  inferObjective,
  inferSubjectKind,
  normalizeAlgorithmSpec,
  normalizeIntentDraft,
  renderSpecForPrompt,
  STRICT_INTENT_POLICY,
  toIntentSpec,
  type IntentDraft,
} from '@barbican/shared';
import { extractIntent } from '../apps/scout/lib/intent.ts';
import { generateSpec } from '../apps/scout/lib/spec.ts';

let pass = 0;
const failures: string[] = [];
const check = (name: string, condition: boolean, detail?: string): void => {
  if (condition) pass += 1;
  else failures.push(detail ? `${name} —— ${detail}` : name);
};

const draft = (patch: Partial<IntentDraft> = {}): IntentDraft => ({ ...emptyDraft('测试问题'), ...patch });

// ───────────────────────── 段 1：澄清闸 ─────────────────────────

// 空草稿：只问两项——对象与目标。形态由系统按目标推定，用途按缺省策略（代码缺省为最严），
// 两者都不做成选择题：那是让用户替系统做需求分析，问出来的答案反而更差。
const emptyAssessment = assessIntent(draft());
const emptyFields = emptyAssessment.questions.map((q) => q.field);
check('空草稿判定为未澄清', !emptyAssessment.complete);
// 只剩一个问题：要回答什么。粒度与形态都是技术判断，由系统推断并回显——
// 把它们做成选择题，等于让用户用系统的内部字段重述自己的需求。
check('空草稿只问目标', emptyFields.length === 1 && emptyFields[0] === 'objective', emptyFields.join(','));
check('形态与用途不占用提问', !emptyFields.includes('outputForm') && !emptyFields.includes('usage'), emptyFields.join(','));
check('每个问题都给了「为什么要问」', emptyAssessment.questions.every((q) => q.why.trim().length > 10));

// 目标兜底：用户开口问的事，问句本身就是目标。
// 实测「我想在杭州开一家水果店，选哪个小区比较好」被模型判成空目标，系统于是反问
// 「用一句话说明这次要回答什么问题」——用户明明已经问了，这一轮纯属白耗。
// 兜底只做摘取、不改写：改写会引入用户没说的分析维度。
const FRUIT = '我想在杭州开一家水果店，选哪个小区比较好';
check('目标兜底 问句原话即目标', inferObjective(FRUIT) === FRUIT, String(inferObjective(FRUIT)));
check('目标兜底 陈述式需求仍留给澄清', inferObjective('我想开一家水果店') === null, String(inferObjective('我想开一家水果店')));
check('目标兜底 太短的问句不接管', inferObjective('好吗？') === null, String(inferObjective('好吗？')));
check('目标兜底 疑问词不宽到误伤陈述', inferObjective('我什么都想要') === null, String(inferObjective('我什么都想要')));

const fruitDraft = normalizeIntentDraft({ subject: { kind: null } }, FRUIT);
check('目标兜底 模型漏抽时从原话补', fruitDraft.objective === FRUIT, String(fruitDraft.objective));
check('粒度推断 按原话落到地区', fruitDraft.subjectKind === 'region', String(fruitDraft.subjectKind));
const fruitAssessment = assessIntent(fruitDraft);
check(
  '目标兜底 不再白问一轮「要回答什么」',
  !fruitAssessment.questions.some((q) => q.field === 'objective'),
  fruitAssessment.questions.map((q) => q.field).join(','),
);
// 「选哪个小区」已经说了地区粒度，只是没说「我要按地区分析」这句元话。
// 把缺少元话当成缺少意图，就会拿一道无意义的选择题拦住整条链路。
check('水果店问题直接通过澄清', fruitAssessment.complete, fruitAssessment.questions.map((q) => q.field).join(','));

// 粒度推断的三条不变量：指向个体时宁可判严、聚合线索落到地区、无线索落 other。
check('粒度推断 个体线索（涉诉/身份证）', inferSubjectKind('查这个人的涉诉记录') === 'person');
check('粒度推断 聚合线索（小区/片区）', inferSubjectKind('选哪个小区开店') === 'region');
check('粒度推断 无线索落 other', inferSubjectKind('帮我把这个东西处理一下') === 'other');
check('粒度推断 个体优先于聚合（往严判）', inferSubjectKind('这个城市里张三的涉诉情况') === 'person', String(inferSubjectKind('这个城市里张三的涉诉情况')));
// 反向校验：聚合语境里的「手机号/个人征信」不该被判成个体核查，否则正常的数据统计全被误伤。
check('粒度推断 不把聚合统计误判为个体', inferSubjectKind('统计各城市手机号覆盖率与个人征信查询次数') === 'region', String(inferSubjectKind('统计各城市手机号覆盖率与个人征信查询次数')));

// 合规判定取更严的一侧：模型判地区、原话有单体线索时不能放过。这条是 §1.4 的后门测试。
const sneaky = assessIntent(
  draft({
    raw: '这个城市里张三的涉诉情况',
    subjectKind: 'region',
    objective: '这个城市里张三的涉诉情况',
    usage: 'external-attestation',
  }),
);
check('模型判地区也挡不住个体线索', sneaky.rejection !== null, JSON.stringify(sneaky.rejection));

// 默认用途取最严口径。这条有代价也要认：未指定用途 + 个人对象 = 直接拒，
// 系统不能因为「没人说明用途」就默认放行个人核查。
const personNoUsage = assessIntent(draft({ subjectKind: 'person', objective: '查某人有无涉诉', outputForm: 'verdict' }));
check('未指定用途 + 个人对象 → 直接拒（不陪问答）', personNoUsage.rejection !== null);
check('该拒绝仍不提问', personNoUsage.questions.length === 0);

// 兜底值：形态按目标推定、用途取最严口径，但**必须自报来源**——
// 不留来源就分不清「他选了出证」还是「没人选，系统按出证算的」，两者责任完全不同。
const specFallback = toIntentSpec(draft({ subjectKind: 'region', objective: '哪个地方生意好做' }), 'intent-fb');
check(
  '用途兜底为对外出证并标记来源',
  specFallback.usage === 'external-attestation' && specFallback.usageSource === 'default',
  `${specFallback.usage}/${specFallback.usageSource}`,
);
check(
  '形态兜底按目标推定并标记来源',
  specFallback.outputForm === 'ranking' && specFallback.outputFormSource === 'inferred',
  `${specFallback.outputForm}/${specFallback.outputFormSource}`,
);
check('推定 名单类目标 → record-set', toIntentSpec(draft({ subjectKind: 'region', objective: '哪些企业经营异常' }), 'i1').outputForm === 'record-set');
check('推定 判定类目标 → verdict', toIntentSpec(draft({ subjectKind: 'region', objective: '该地区是否达标' }), 'i2').outputForm === 'verdict');
check('推定 分级类目标 → classification', toIntentSpec(draft({ subjectKind: 'organization', objective: '按风险分级归类' }), 'i3').outputForm === 'classification');
// 模型给了形态就用模型的，且来源标为 model（不能把模型判断说成系统推定）。
const specFromModel = toIntentSpec(draft({ subjectKind: 'region', objective: '哪个地方好', outputForm: 'score' }), 'i4');
check('模型给出形态时不覆盖、来源标 model', specFromModel.outputForm === 'score' && specFromModel.outputFormSource === 'model');

// ───────── 用途策略：缺省口径由部署方配置，代码里只放可选项 ─────────
// 这三条守的是同一件事：政策变了，行为必须跟着变——行为若不变，说明缺省值还是被写死的。
const balancedPerson = assessIntent(
  draft({ subjectKind: 'person', objective: '查某人有无涉诉', outputForm: 'verdict' }),
  BALANCED_INTENT_POLICY,
);
check('常规口径：未指定用途 + 个人对象不再硬拒', balancedPerson.rejection === null);
check('常规口径：个人对象仍需问对象/目标之外的事', balancedPerson.questions.every((q) => q.field !== 'usage'));

const askAssessment = assessIntent(draft({ subjectKind: 'region', objective: '哪个地方生意好做' }), ASK_USAGE_POLICY);
check('逐次确认策略：必须问用途', askAssessment.questions.some((q) => q.field === 'usage'), askAssessment.questions.map((q) => q.field).join(','));
check(
  '逐次确认策略：不替人补缺省',
  (() => {
    try {
      toIntentSpec(draft({ subjectKind: 'region', objective: 'x' }), 'i-ask', ASK_USAGE_POLICY);
      return false;
    } catch {
      return true;
    }
  })(),
);

const balancedSpec = toIntentSpec(draft({ subjectKind: 'region', objective: '哪个地方生意好做' }), 'i-bal', BALANCED_INTENT_POLICY);
check(
  '常规口径：缺省用途为内部决策且记录策略 id',
  balancedSpec.usage === 'internal-decision' && balancedSpec.usageSource === 'default' && balancedSpec.usagePolicyId === 'balanced',
  `${balancedSpec.usage}/${balancedSpec.usageSource}/${balancedSpec.usagePolicyId}`,
);
check(
  '人明确指定用途时不记策略 id',
  toIntentSpec(draft({ subjectKind: 'region', objective: 'x', usage: 'demonstration' }), 'i-h', STRICT_INTENT_POLICY).usagePolicyId === undefined,
);
check('策略标签可用于回显', STRICT_INTENT_POLICY.label.includes('对外出证') && ASK_USAGE_POLICY.defaultUsage === null);

// 模型给的 usage 绝不能生效——这是 FR-601 的硬要求。
const fromModel = normalizeIntentDraft({ subject: { kind: 'person' }, outputForm: 'verdict', usage: 'external-attestation' }, '查某人有无犯罪记录');
check('模型给的 usage 不写入草稿', fromModel.usage === null);
check('模型给的 usage 保留为待确认提议', fromModel.proposedUsage === 'external-attestation');

// §1.4 能力边界：对外出证 + 个人 = 个体核查出证，直接不做。
const rejected = assessIntent(draft({ subjectKind: 'person', usage: 'external-attestation', objective: '出无犯罪记录证明', outputForm: 'verdict' }));
check('对外出证 + 个人触发拒绝', rejected.rejection !== null, JSON.stringify(rejected.rejection));
check('拒绝时不继续提问（问也解决不了）', rejected.questions.length === 0);

// 身份因子不再是必答项。它不参与任何判定（可行性裁决不读它），只决定规格里
// 「需要哪个键才能落到个体」那句话——为它拦一轮，代价是所有人都多付一次点击。
const personNoKey = assessIntent(draft({ subjectKind: 'person', objective: 'x', outputForm: 'verdict', usage: 'internal-decision' }));
check('个人对象缺身份因子也不再拦人', personNoKey.complete, personNoKey.questions.map((q) => q.field).join(','));
check('身份因子可从原话补', inferIdentityFactors('按身份证筛出高风险个体').includes('id_card'));
const regionNoKey = assessIntent(draft({ subjectKind: 'region', objective: 'x', outputForm: 'ranking', usage: 'internal-decision' }));
check('地区对象不要求身份因子', regionNoKey.complete, regionNoKey.questions.map((q) => q.field).join(','));

// 回答回填：非法值直接拒，不做最近似匹配。
const badAnswer = applyClarifyAnswers(draft(), [{ field: 'outputForm', values: ['随便'] }]);
check('非法枚举值被拒', !badAnswer.ok);
const switched = applyClarifyAnswers(draft({ subjectKind: 'person', identityFactors: ['id_card'] }), [{ field: 'subjectKind', values: ['region'] }]);
check('换粒度后旧身份因子被清空', switched.ok && switched.draft.identityFactors.length === 0);

// 答全 → 转为正式规格；未答全 → 转换必须抛错。
const fullDraft: IntentDraft = draft({ subjectKind: 'region', objective: '看哪省进出口规模最大', outputForm: 'ranking', usage: 'demonstration' });
check('答全后判定为已澄清', assessIntent(fullDraft).complete);
const spec1 = toIntentSpec(fullDraft, 'intent-1');
check('意图规格字段完整', spec1.subject.kind === 'region' && spec1.usage === 'demonstration' && spec1.id === 'intent-1');
check('描述句含对象与用途', describeIntent(spec1).includes('地区') && describeIntent(spec1).includes('演示'));
let threw = false;
try {
  toIntentSpec(draft(), 'intent-x');
} catch {
  threw = true;
}
check('未澄清不得转为 IntentSpec', threw);

// ───────────────────────── 段 3：算法规格 ─────────────────────────

const goodSpec = {
  inputs: [{ name: 'topN', type: 'number', required: false, description: '前 N 名' }],
  steps: [
    { order: 2, action: '按指标排序', target: '聚合结果' },
    { order: 1, action: '按地区聚合', target: 'gov_resources' },
  ],
  rules: [{ when: '某方案字段齐备', then: '记为可落地', basis: '字段清单是直接证据' }],
  outputSchema: [{ name: '地区', type: 'string', description: '省级行政区' }],
  caveats: ['只覆盖目录元数据，不含业务记录'],
};
const normalized = normalizeAlgorithmSpec(goodSpec, { id: 'spec-1', intentId: 'intent-1' });
check('合法规格通过校验', normalized.ok);
check('步骤按 order 排序', normalized.ok && normalized.spec.steps[0].action === '按地区聚合');

const noCaveats = normalizeAlgorithmSpec({ ...goodSpec, caveats: [] }, { id: 's', intentId: 'i' });
check('caveats 为空即拒（边界声明不可省）', !noCaveats.ok, noCaveats.ok ? '' : noCaveats.reason);
const noSteps = normalizeAlgorithmSpec({ ...goodSpec, steps: [] }, { id: 's', intentId: 'i' });
check('steps 为空即拒', !noSteps.ok);
const badType = normalizeAlgorithmSpec({ ...goodSpec, inputs: [{ name: 'a', type: 'object', required: true, description: '' }] }, { id: 's', intentId: 'i' });
check('参数类型非法即拒', !badType.ok);

if (normalized.ok) {
  const block = renderSpecForPrompt(normalized.spec);
  check('提示词块含步骤与边界声明', block.includes('按地区聚合') && block.includes('只覆盖目录元数据'));
  check('提示词块明确「不得增加逻辑」', block.includes('不得增加') || block.includes('只允许逐条翻译'));
}

// ───────────────────────── mock 通路：抽取与规格 ─────────────────────────

void (async () => {
  const cityExtract = await extractIntent('统计各城市用户数量分布');
  check('mock 抽取识别地区对象', cityExtract.ok && cityExtract.draft.subjectKind === 'region');
  check('mock 抽取识别排序形态', cityExtract.draft.outputForm === 'ranking');
  check('mock 抽取不填用途（用途只走默认最严口径）', cityExtract.draft.usage === null);

  const vague = await extractIntent('帮我把这个东西处理一下');
  check('含糊问题不编一个具体主体', vague.draft.subjectKind === 'other', String(vague.draft.subjectKind));
  check('含糊问题不猜形态', vague.draft.outputForm === null);

  // 夹具路径与真实路径共用同一条兜底：否则同一条需求在两种模式下会问不同的问题。
  const mockFruit = await extractIntent(FRUIT, { provider: 'mock' });
  check('目标兜底 夹具模式同样补齐', mockFruit.draft.objective === FRUIT, String(mockFruit.draft.objective));
  check('夹具模式同样推断粒度', mockFruit.draft.subjectKind === 'region', String(mockFruit.draft.subjectKind));

  const intent = toIntentSpec(
    draft({ subjectKind: 'region', objective: '哪个地方外贸生意好做', outputForm: 'ranking', usage: 'internal-decision' }),
    'intent-demo',
  );
  const exported = await generateSpec('我是进口商，哪个地方的生意好做？我能用这些数据算出什么？', intent, 'spec-demo');
  check('mock 规格生成成功', exported.ok && exported.spec !== null, exported.reason ?? '');
  if (exported.spec) {
    const cols = exported.spec.outputSchema.map((f) => f.name);
    // 规格必须与夹具代码实际产出的列一致，否则演示里会出现「规格写 A、代码算 B」。
    check(
      '规格输出列与逐地区交付夹具一致',
      ['地区', '证据资源数', '数据量合计', '主推数据', '开放类型', '更新频率'].every((c) => cols.includes(c)),
      cols.join(','),
    );
    // 矩阵判定已收归平台裁决（FR-602）：规格里若再出现「可落地」，说明生成代码又自己算了一遍。
    check('规格不再自带可落地判定', !cols.includes('可落地') && !cols.includes('方案'), cols.join(','));
    check('规格至少一条判定规则', exported.spec.rules.length >= 1);
    check('规格边界声明非空', exported.spec.caveats.length >= 2);
    check('边界声明写明口径限制', exported.spec.caveats.some((c) => c.includes('目录')));
  }

  // 个人 + 内部决策：必须自动补一条「不得对外出证」，这句是日后追责时的尽责证据。
  const personIntent = toIntentSpec(
    draft({ subjectKind: 'person', identityFactors: ['id_card'], objective: '筛选高风险个体', outputForm: 'verdict', usage: 'internal-decision' }),
    'intent-person',
  );
  const personSpec = await generateSpec('按身份证筛出风险个体', personIntent, 'spec-person');
  check(
    '个人 + 内部决策自动补出证禁令',
    personSpec.ok && personSpec.spec!.caveats.some((c) => c.includes('不得作为对外证明')),
    personSpec.ok ? personSpec.spec!.caveats.join(' | ') : personSpec.reason,
  );
  check(
    '每条规格都声明「依据用户原话推导」',
    personSpec.ok && personSpec.spec!.caveats.some((c) => c.includes('用户原话')),
  );

  for (const f of failures) console.log('✗', f);
  console.log(`段 1/3 意图与规格：${pass}/${pass + failures.length} 通过`);
  process.exit(failures.length > 0 ? 1 : 0);
})();
