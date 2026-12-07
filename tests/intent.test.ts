// 段 1/段 3 单测：意图判定与算法规格（FR-601/603）。
// 重点不在「能生成」，而在三处不变量：
//   ① 用途只能由人或部署方策略给，不可推断；
//   ② 能从原话推出来的事，不许拿来拦住整条链路（澄清卡不是流程装饰）；
//   ③ 规格必须有 caveats——没有边界声明的规格会让调用方把「没查到」当成「不存在」。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
import {
  applyClarifyAnswers,
  ASK_USAGE_POLICY,
  assessIntent,
  BALANCED_INTENT_POLICY,
  buildIntentDraft,
  describeIntent,
  inferIdentityFactors,
  inferSubjectKind,
  normalizeAlgorithmSpec,
  renderSpecForPrompt,
  STRICT_INTENT_POLICY,
  toIntentSpec,
  type IntentDraft,
} from '@barbican/shared';
import { generateSpec, SPEC_SYSTEM_PROMPT } from '../apps/scout/lib/spec.ts';

let pass = 0;
const failures: string[] = [];
const check = (name: string, condition: boolean, detail?: string): void => {
  if (condition) pass += 1;
  else failures.push(detail ? `${name} —— ${detail}` : name);
};

const FRUIT = '我想在杭州开一家水果店，选哪个小区比较好';
const draft = (patch: Partial<IntentDraft> = {}): IntentDraft => ({ ...buildIntentDraft('测试问题'), ...patch });

// ───────────────────────── 段 1：意图判定 ─────────────────────────

// 段 1 不再调模型：同一句话必须永远得到同一个意图。
// 「谁定的粒度」这类来源字段已经删除——既然全部来自推断，标一句「inferred」只是噪音。
const fruit = buildIntentDraft(FRUIT);
check('目标就是原话（不改写、不摘句）', fruit.objective === FRUIT, fruit.objective);
check('粒度按「小区」推断为地区', fruit.subjectKind === 'region', fruit.subjectKind);
check('草稿不携带用途（用途只能由人或策略给）', fruit.usage === null);
check('水果店问题零提问', assessIntent(fruit).complete, assessIntent(fruit).questions.map((q) => q.field).join(','));

// 含糊问题也不再反问目标：原话就是要回答的问题，系统没资格要求人先替它把需求写规整。
const vague = buildIntentDraft('帮我把这个东西处理一下');
check('含糊问题不编一个具体主体', vague.subjectKind === 'other', vague.subjectKind);
check('含糊问题同样零提问', assessIntent(vague).complete, assessIntent(vague).questions.map((q) => q.field).join(','));

// 陈述式需求（没说要回答什么）也照原话走：它至少是一个明确的输入，
// 而「请先说明你要回答什么」只是把整理需求的工作推回给用户。
const statement = buildIntentDraft('我想开一家水果店');
check('陈述式需求不追问目标', assessIntent(statement).complete, assessIntent(statement).questions.map((q) => q.field).join(','));

// 粒度推断的四条不变量：指向个体时宁可判严、聚合线索落到地区、无线索落 other。
check('粒度推断 个体线索（涉诉/身份证）', inferSubjectKind('查这个人的涉诉记录') === 'person');
check('粒度推断 聚合线索（小区/片区）', inferSubjectKind('选哪个小区开店') === 'region');
check('粒度推断 无线索落 other', inferSubjectKind('帮我把这个东西处理一下') === 'other');
check(
  '粒度推断 个体优先于聚合（往严判）',
  inferSubjectKind('这个城市里张三的涉诉情况') === 'person',
  String(inferSubjectKind('这个城市里张三的涉诉情况')),
);
// 反向校验：聚合语境里的「手机号/个人征信」不该被判成个体核查，否则正常的数据统计全被误伤。
check(
  '粒度推断 不把聚合统计误判为个体',
  inferSubjectKind('统计各城市手机号覆盖率与个人征信查询次数') === 'region',
  String(inferSubjectKind('统计各城市手机号覆盖率与个人征信查询次数')),
);

// 合规判定取更严的一侧：草稿判地区、原话有单体线索时不能放过。这条是 §1.4 的后门测试。
const sneaky = assessIntent(
  draft({
    raw: '这个城市里张三的涉诉情况',
    subjectKind: 'region',
    objective: '这个城市里张三的涉诉情况',
    usage: 'external-attestation',
  }),
);
check('草稿判地区也挡不住原话里的个体线索', sneaky.rejection !== null, JSON.stringify(sneaky.rejection));

// 默认用途取最严口径。这条有代价也要认：未指定用途 + 个人对象 = 直接拒，
// 系统不能因为「没人说明用途」就默认放行个人核查。
const personNoUsage = assessIntent(draft({ subjectKind: 'person', objective: '查某人有无涉诉' }));
check('未指定用途 + 个人对象 → 直接拒（不陪问答）', personNoUsage.rejection !== null);
check('该拒绝仍不提问', personNoUsage.questions.length === 0);

// ───────── 用途策略：缺省口径由部署方配置，代码里只放可选项 ─────────
// 这三条守的是同一件事：政策变了，行为必须跟着变——行为若不变，说明缺省值还是被写死的。
const balancedPerson = assessIntent(draft({ subjectKind: 'person', objective: '查某人有无涉诉' }), BALANCED_INTENT_POLICY);
check('常规口径：未指定用途 + 个人对象不再硬拒', balancedPerson.rejection === null);
check('常规口径：不再追问任何字段', balancedPerson.complete, balancedPerson.questions.map((q) => q.field).join(','));

const askAssessment = assessIntent(draft({ subjectKind: 'region', objective: '哪个地方生意好做' }), ASK_USAGE_POLICY);
check(
  '逐次确认策略：必须问用途（且只问用途）',
  askAssessment.questions.length === 1 && askAssessment.questions[0].field === 'usage',
  askAssessment.questions.map((q) => q.field).join(','),
);
check('每个问题都给了「为什么要问」', askAssessment.questions.every((q) => q.why.trim().length > 10));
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

// 形态按目标推定：模型不参与，人也不参与。推错的代价低（结果页一眼看得出是名单还是排名），
// 而每轮多问一道「你要排名还是判定」的代价，是所有人每轮都要多付一次。
check('推定 名单类目标 → record-set', toIntentSpec(draft({ objective: '哪些企业经营异常', usage: 'internal-decision' }), 'i1').outputForm === 'record-set');
check('推定 判定类目标 → verdict', toIntentSpec(draft({ objective: '该地区是否达标', usage: 'internal-decision' }), 'i2').outputForm === 'verdict');
check('推定 分级类目标 → classification', toIntentSpec(draft({ objective: '按风险分级归类', usage: 'internal-decision' }), 'i3').outputForm === 'classification');
check('推定 默认落到排序', toIntentSpec(draft({ objective: '哪个地方生意好做', usage: 'internal-decision' }), 'i4').outputForm === 'ranking');

// §1.4 能力边界：对外出证 + 个人 = 个体核查出证，直接不做。
const rejected = assessIntent(draft({ subjectKind: 'person', usage: 'external-attestation', objective: '出无犯罪记录证明' }));
check('对外出证 + 个人触发拒绝', rejected.rejection !== null, JSON.stringify(rejected.rejection));
check('拒绝时不继续提问（问也解决不了）', rejected.questions.length === 0);

// 身份因子不再是必答项。它不参与任何判定（可行性裁决不读它），只决定规格里
// 「需要哪个键才能落到个体」那句话——为它拦一轮，代价是所有人都多付一次点击。
const personNoKey = assessIntent(draft({ subjectKind: 'person', objective: 'x', usage: 'internal-decision' }));
check('个人对象缺身份因子也不再拦人', personNoKey.complete, personNoKey.questions.map((q) => q.field).join(','));
check('身份因子可从原话补', inferIdentityFactors('按身份证筛出高风险个体').includes('id_card'));

// 回答回填：只收用途。其余字段人填了也不生效，那就不能假装收下——
// 「界面显示 A、实际按 B 判」比直接报错更糟。
const answered = applyClarifyAnswers(buildIntentDraft(FRUIT), [{ field: 'usage', values: ['internal-decision'] }]);
check('用途可回填', answered.ok && answered.draft.usage === 'internal-decision');
const badValue = applyClarifyAnswers(buildIntentDraft(FRUIT), [{ field: 'usage', values: ['随便'] }]);
check('非法用途被拒', !badValue.ok);
const badField = applyClarifyAnswers(buildIntentDraft(FRUIT), [{ field: 'subjectKind' as 'usage', values: ['person'] }]);
check('非用途字段一律拒（推断产物不收人改）', !badField.ok, badField.ok ? '' : badField.reason);

// 答全 → 转为正式规格；用途没定 → 转换必须抛错。
const fullDraft: IntentDraft = draft({ objective: '看哪省进出口规模最大', usage: 'demonstration' });
check('用途给定后判定为可进下一段', assessIntent(fullDraft).complete);
const spec1 = toIntentSpec(fullDraft, 'intent-1');
check('意图规格字段完整', spec1.subject.kind === 'other', spec1.subject.kind);
check('意图规格保留用途与 id', spec1.usage === 'demonstration' && spec1.id === 'intent-1');
check('描述句含对象推断说明与用途', describeIntent(spec1).includes('按原话推断') && describeIntent(spec1).includes('演示'));
let threw = false;
try {
  toIntentSpec(draft({ usage: null }), 'intent-x', ASK_USAGE_POLICY);
} catch {
  threw = true;
}
check('用途未定不得转为 IntentSpec', threw);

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

// ───────────────────────── 真实通路：规格生成（夹具） ─────────────────────────

void (async () => {
  const intent = toIntentSpec(
    draft({ subjectKind: 'region', objective: '哪个地方外贸生意好做', usage: 'internal-decision' }),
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
    draft({ subjectKind: 'person', identityFactors: ['id_card'], objective: '筛选高风险个体', usage: 'internal-decision' }),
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

  // ───────────────────── 参数名防线：中文参数名 → 拒 → 带原因重试 ─────────────────────
  // 真实事故：模型把参数名写成「地区名称 / 统计年份 / 排序方向 / 上榜品类数」，
  // 被执行侧标识符规则整份拒掉。修复是双层：提示词明确标识符规则 + 失败带原因重试一次。
  // 重试不是静默修正——重试产物仍要过同一道 normalize 校验。

  const zhParamsSpec = JSON.stringify({
    inputs: [
      { name: '地区名称', type: 'string', required: true, description: '地区名称', maxLength: 20 },
      { name: '统计年份', type: 'number', required: true, description: '统计年份', minimum: 2015, maximum: 2026, integer: true },
      { name: '排序方向', type: 'string', required: true, description: '排序方向', enum: ['降序', '升序'] },
      { name: '上榜品类数', type: 'number', required: true, description: '上榜品类数', minimum: 1, maximum: 20, integer: true },
    ],
    steps: [{ order: 1, action: '按地区聚合目录条目', target: 'gov_resources' }],
    rules: [],
    outputSchema: [
      { name: '地区', type: 'string', description: '地区名称' },
      { name: '数据量合计', type: 'number', description: '目录登记的数据量合计' },
    ],
    caveats: ['目录元数据不含业务明细，结论只反映登记面'],
  });
  const fixedSpec = JSON.stringify({
    inputs: [
      { name: 'region', type: 'string', required: true, description: '地区名称', maxLength: 20 },
      { name: 'year_from', type: 'number', required: true, description: '统计年份（起）', minimum: 2015, maximum: 2026, integer: true },
      { name: 'order_dir', type: 'string', required: true, description: '排序方向', enum: ['降序', '升序'] },
      { name: 'top_n', type: 'number', required: true, description: '上榜品类数', minimum: 1, maximum: 20, integer: true },
    ],
    steps: [{ order: 1, action: '按地区聚合目录条目', target: 'gov_resources' }],
    rules: [],
    outputSchema: [
      { name: '地区', type: 'string', description: '地区名称' },
      { name: '数据量合计', type: 'number', description: '目录登记的数据量合计' },
    ],
    caveats: ['目录元数据不含业务明细，结论只反映登记面'],
  });

  let retryCalls = 0;
  const retryPrompts: string[] = [];
  const flakyChat = async (_system: string, user: string): Promise<string> => {
    retryCalls += 1;
    retryPrompts.push(user);
    return retryCalls === 1 ? zhParamsSpec : fixedSpec;
  };
  const retried = await generateSpec(
    '按地区看外贸数据量', intent, 'spec-retry',
    { provider: 'openai' }, undefined, undefined, flakyChat,
  );
  check('中文参数名第一次被拒后触发重试（恰一次）', retryCalls === 2, `对话调用次数 ${retryCalls}`);
  check('重试提示词携带失败原因', (retryPrompts[1] ?? '').includes('参数名不合法'));
  check('重试后采纳修正结果且参数名全为合法标识符', retried.ok === true && (retried.spec?.inputs ?? []).every((p) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p.name)), retried.ok ? (retried.spec?.inputs ?? []).map((p) => p.name).join(',') : (retried.reason ?? ''));
  check('重试规格的边界声明非空', retried.ok === true && (retried.spec?.caveats ?? []).length > 0);

  const rejected = await generateSpec(
    '按地区看外贸数据量', intent, 'spec-reject',
    { provider: 'openai' }, undefined, undefined, async () => zhParamsSpec,
  );
  check('两次都被拒时如实报错，不做静默修正', !rejected.ok && (rejected.reason ?? '').includes('参数名不合法'), rejected.reason ?? '意外成功');

  check('系统提示词明确参数名禁中文且给出标识符示例', SPEC_SYSTEM_PROMPT.includes('禁止中文') && SPEC_SYSTEM_PROMPT.includes('"region"'));

  for (const f of failures) console.log('✗', f);
  console.log(`段 1/3 意图与规格：${pass}/${pass + failures.length} 通过`);
  process.exit(failures.length > 0 ? 1 : 0);
})();
