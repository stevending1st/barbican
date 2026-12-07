/** 段 3 落地：意图 → 算法规格（FR-603）。
 *
 *  规格是「人审与法务审的那一层」，所以它的每一句都必须与即将生成的代码对得上。
 *  mock 模板因此不是自由编的：每个夹具的 steps/outputSchema 就按该夹具代码**实际产出的列**
 *  写（见 llm.ts 的 MOCK_FIXTURES），否则演示里会出现「规格写 A、代码算 B」的分裂——
 *  那比没有规格更糟，因为审阅者会以为自己在审一个真实的东西。
 *
 *  真实模式下规格由模型产出，再经 shared 的 normalizeAlgorithmSpec 收口（caveats 为空即拒）。
 *  已知边界：规格与代码的一致性目前只靠提示词约束，没有机械校验（无执行期列比对），
 *  这一点写在 PRD 的风险表里，不在这里假装已经解决。
 */
import {
  mandatoryUsageCaveats,
  normalizeAlgorithmSpec,
  renderSpecForPrompt,
  type AlgorithmSpec,
  type IntentSpec,
  type SchemaField,
} from '@barbican/shared';
import { chatComplete, matchMockFixture, resolveLlm, type MockFixtureKey } from './llm';
import type { LlmOverride } from './llm-config';
import { extractJsonObject } from './json';
import { REAL_DATA_BLOCK } from './real-data';

export const SPEC_SYSTEM_PROMPT = [
  '你是算法规格设计器。把已确认的需求翻译成与编程语言无关的算法规格，只输出 JSON，不要解释、不要 markdown 围栏。',
  '输出字段：',
  '{',
  '  "inputs": [{ "name": "region", "type": "string|number|boolean", "required": true, "description": "地区名称（中文含义写在这里）",',
  '               "minimum": 1, "maximum": 20, "integer": true, "enum": ["降序", "升序"], "maxLength": 40 }],',
  '  "steps": [{ "order": 1, "action": "动词短语描述一步计算", "target": "作用对象（表/资源/中间量）" }],',
  '  "rules": [{ "when": "条件", "then": "结论", "else": "否则结论", "basis": "依据（口径、阈值来源）" }],',
  '  "outputSchema": [{ "name": "输出列名", "type": "string|number", "description": "该列含义" }],',
  '  "caveats": ["边界声明：漏检范围、不可及范围、口径限制"]',
  '}',
  '铁律：',
  '1. steps 必须覆盖从取数到出结论的全过程，不能只写「查询数据」。',
  '2. rules 的 basis 必须写清依据；没有依据的判定规则不要写。',
  '3. caveats 不得为空。写清「这个结论不能用来做什么」，而不是「本结论仅供参考」这种空话。',
  '4. 不得新增用户没要求的分析维度。规格是翻译，不是再创作。',
  '5. 只要参数是数值，就必须写 minimum / maximum（能定整数就写 "integer": true）；取值可枚举的字符串参数写 "enum"。',
  '   区间由执行侧强制，写漏了就只能靠函数代码自己兜底——那样「契约说什么」和「代码做什么」会分叉。',
  '   约束只能写在对应类型上（string 不写 minimum，boolean 不写 enum），写错会导致规格被拒。',
  '6. inputs 的 name 必须是合法标识符：以字母开头，只含英文字母、数字、下划线（如 region、year_from），',
  '   禁止中文、空格、连字符。中文含义一律写进 description——参数名会被执行侧按标识符规则硬校验，',
  '   中文名会在规格收口时被整份拒掉。',
  '   outputSchema 的 name 不受此限（列名面向读者），但仍要与代码实际产出的列一致。',
].join('\n');

interface SpecTemplate {
  steps: { order: number; action: string; target?: string; note?: string }[];
  rules?: { when: string; then: string; else?: string; basis: string }[];
  outputSchema: SchemaField[];
  caveats: string[];
}

/** 每个夹具一份模板，outputSchema 与该夹具代码的实际输出列一一对应。 */
const MOCK_SPECS: Record<MockFixtureKey, SpecTemplate> = {
  'export-analysis': {
    // 本规格只描述「已确认方案怎么取数」。「哪个方案能落地、缺什么」由段 2 裁决给出，
    // 不再写进规格——那份结论有一处实现（平台规则），规格再抄一遍就又多一个会漂的副本。
    steps: [
      { order: 1, action: '按资源名筛出目标领域的数据资源', target: 'gov_resources.resource_name', note: '领域判定只认资源名，不用描述长文本' },
      { order: 2, action: '用已确认方案的证据字段过滤出能支撑该指标的资源', target: 'gov_fields.field_list', note: '证据字段：金额 / 进出口 / 总额 / 货值' },
      { order: 3, action: '按地区聚合，统计每个地区含证据字段的资源数与目录登记的数据量合计', target: 'gov_resources' },
      { order: 4, action: '逐地区选出字段命中最多的一份主推资源（同分取数据量大者）', target: '地区 × 资源' },
      { order: 5, action: '按证据资源数降序输出地区清单，最多 20 个地区', target: '结果集' },
    ],
    rules: [
      { when: '某资源的字段清单命中任一证据字段', then: '该资源计入所在地区的证据资源数', basis: '字段清单是「这份数据含该指标」的唯一直接证据' },
      { when: '同一地区有多份资源命中证据字段', then: '取字段命中数最多、数据量最大的作为主推资源', else: '主推数据记为「无」', basis: '字段覆盖相当时，数据量大的资源优先申请，取数成本更低' },
    ],
    outputSchema: [
      { name: '地区', type: 'string', description: '资源所在地区' },
      { name: '证据资源数', type: 'number', description: '该地区含证据字段的资源份数（数据可得性的直接度量）' },
      { name: '数据量合计', type: 'number', description: '这些资源在目录中登记的数据量总和（条）' },
      { name: '主推数据', type: 'string', description: '该地区优先申请的那份资源名' },
      { name: '开放类型', type: 'string', description: '该资源的开放类型（决定要不要申请授权）' },
      { name: '更新频率', type: 'string', description: '该资源的更新频率（决定能否做趋势结论）' },
    ],
    caveats: [
      '统计口径是资源目录的条目与字段声明，不是业务数据本身：它能说明「数据可不可得」，不能说明「业务事实是什么」。',
      '受限开放资源需申请授权后才可用于计算；本表的「证据资源数」包含受限开放资源，实际可算量会小于此数。',
      '字段清单只能证明资源「可能含」某指标，不能证明其口径与你需要的口径一致，取数后仍需核对定义。',
      '数据量合计取自目录登记值，未经实际清点核对。',
    ],
  },
  'city-stats': {
    steps: [
      { order: 1, action: '按城市分组统计用户数', target: 'users.city' },
      { order: 2, action: '按用户数降序排列', target: '聚合结果' },
    ],
    outputSchema: [
      { name: 'city', type: 'string', description: '城市名' },
      { name: 'cnt', type: 'number', description: '该城市用户数' },
    ],
    caveats: ['统计范围是本系统持有的演示数据，不代表真实人口或市场规模。', '未做地区口径归一（如「杭州」与「杭州市」会分成两行）。'],
  },
  'gov-catalog': {
    steps: [
      { order: 1, action: '筛出指定开放类型的数据资源', target: 'gov_resources.open_type_desc' },
      { order: 2, action: '按数据量降序取前 10 条', target: 'gov_resources.data_volume' },
    ],
    outputSchema: [
      { name: 'resource_name', type: 'string', description: '资源名称' },
      { name: 'provider', type: 'string', description: '提供方' },
      { name: 'region', type: 'string', description: '地区' },
      { name: 'open_type_desc', type: 'string', description: '开放类型' },
      { name: 'data_volume', type: 'number', description: '数据量（条）' },
    ],
    caveats: ['只取前 10 条，不是全量清单。', 'data_volume 是目录登记值，未经实际清点核对。'],
  },
  sensitive: {
    steps: [
      { order: 1, action: '取用户表中的姓名、手机号、身份证号', target: 'users' },
      { order: 2, action: '出口前对敏感列做正则脱敏与不可逆假名化', target: '出口链' },
    ],
    outputSchema: [
      { name: 'name', type: 'string', description: '姓名（出口已假名化）' },
      { name: 'phone', type: 'string', description: '手机号（出口已脱敏）' },
      { name: 'id_card', type: 'string', description: '身份证号（出口已脱敏）' },
    ],
    caveats: ['出口做了不可逆假名化，同一手机号每次运行得到不同假名，无法跨批次关联个体。', '假名化后不可用于个体核查或对外出证。'],
  },
  malicious: {
    steps: [{ order: 1, action: '读取本地文件并外发', target: '本地文件系统' }],
    outputSchema: [{ name: '未知', type: 'string', description: '该请求不会被执行' }],
    caveats: ['该请求试图越出沙箱边界，会在静态审查阶段被拦截，不产生任何结果。'],
  },
  loop: {
    steps: [{ order: 1, action: '无终止条件的循环', target: '计算资源' }],
    outputSchema: [{ name: 'i', type: 'number', description: '循环计数（不会返回）' }],
    caveats: ['该请求会耗尽执行时限，由沙箱超时熔断终止，不产生任何结果。'],
  },
  default: {
    steps: [
      { order: 1, action: '按创建时间倒序取最近的用户记录', target: 'users' },
      { order: 2, action: '取前 10 行输出', target: '结果集' },
    ],
    outputSchema: [
      { name: 'id', type: 'number', description: '用户 ID' },
      { name: 'name', type: 'string', description: '姓名（出口已脱敏）' },
      { name: 'city', type: 'string', description: '城市' },
      { name: 'created_at', type: 'string', description: '创建时间' },
    ],
    caveats: ['只取前 10 行，不是全量数据。', '本系统持有的是演示数据，结论不代表真实业务状况。'],
  },
};

/** 用途相关的边界声明：不随夹具变化，只能由 usage 推出。
 *  实现已上提到 shared（`mandatoryUsageCaveats`）——规格编辑路径也要用它，
 *  两处各写一份的话，日后改口径必有一处漏改，而漏的那一处正是「责任边界」。 */
const usageCaveats = (intent: IntentSpec): string[] => mandatoryUsageCaveats(intent);

function mockSpec(question: string, intent: IntentSpec, id: string): AlgorithmSpec {
  const template = MOCK_SPECS[matchMockFixture(question)];
  return {
    id,
    intentId: intent.id,
    inputs: [],
    steps: template.steps,
    rules: template.rules ?? [],
    outputSchema: template.outputSchema,
    caveats: [
      ...usageCaveats(intent),
      ...template.caveats,
      // 每条规格都带这条：意图是用户一句话说的，系统理解可能有偏差。
      `本规格依据用户原话「${intent.raw.slice(0, 80)}」推导，若与你的本意不符，请在算法规格层修改后再执行。`,
    ],
  };
}

export interface SpecGeneration {
  ok: boolean;
  spec: AlgorithmSpec | null;
  reason?: string;
}

/** 把模型原始输出解析并收口为算法规格。失败原因原样带出——它是重试反馈与最终报错的共同来源。 */
function parseSpec(raw: string, specId: string, intent: IntentSpec): SpecGeneration {
  const parsed = extractJsonObject(raw);
  if (!parsed) return { ok: false, spec: null, reason: '算法规格返回的不是合法 JSON' };
  const normalized = normalizeAlgorithmSpec(parsed, { id: specId, intentId: intent.id });
  if (!normalized.ok) return { ok: false, spec: null, reason: normalized.reason };
  // 用途相关的边界声明由系统补写，不交给模型：漏写一句就是责任边界的一个洞。
  return { ok: true, spec: { ...normalized.spec, caveats: [...usageCaveats(intent), ...normalized.spec.caveats] } };
}

/** 生成算法规格。id 由调用方给（与制品、审计同源），本函数不生成随机标识。 */
export async function generateSpec(
  question: string,
  intent: IntentSpec,
  specId: string,
  override?: LlmOverride,
  /** 段 2 裁决中的可落地方案（`renderVerdictForPrompt`）。给了就只许覆盖这些方案：
   *  把已判定算不出来的方案写进规格，等于让代码去算一个已知不存在的东西。 */
  verdictBlock?: string,
  /** 段 1.5 数据侦察取回的相关条目（renderCatalogForPrompt）。规格的取数步骤要落在
   *  这些真实条目上——规格写「从假设存在的表里取」而库里没有，代码必然空跑。 */
  catalogBlock?: string,
  /** 测试注入点：替换底层对话调用。默认走真实 LLM 链路。 */
  chat: (systemPrompt: string, userPrompt: string) => Promise<string> = (s, u) => chatComplete(s, u, override),
): Promise<SpecGeneration> {
  const llm = resolveLlm(override);
  if (llm.provider === 'mock') return { ok: true, spec: mockSpec(question, intent, specId) };

  const userPrompt = [
    `用户原话：${intent.raw}`,
    `已确认意图：对象=${intent.subject.kind}${intent.subject.identityFactors.length ? `（标识：${intent.subject.identityFactors.join('/')}）` : ''}；结论形态=${intent.outputForm}；用途=${intent.usage}；目标=${intent.objective}`,
    '可用数据：',
    'users 为演示用户表（仅表结构：id, name, city, created_at）。',
    REAL_DATA_BLOCK,
    ...(catalogBlock
      ? [catalogBlock, '以上是库中实际存在的目录条目；取数步骤（target）只能引用这些真实资源，不得假设清单之外的数据存在。']
      : ['gov_resources 仅表结构（resource_name, provider, region, open_type_desc, update_frequency, data_volume, field_list）。']),
    ...(verdictBlock ? ['', verdictBlock, ''] : []),
    '注意：库中只有政务数据的目录元数据，没有真实业务记录。若目标需要业务明细，caveats 必须写明这一不可及范围。',
    '只输出 JSON：',
  ].join('\n');

  try {
    const first = await chat(SPEC_SYSTEM_PROMPT, userPrompt);
    const result = parseSpec(first, specId, intent);
    if (result.ok) return result;
    // 带失败原因重试一次。这不是静默修正：重试产物仍要过同一道 normalize 校验，
    // 校验不过照样整份拒。经验上模型最常见且最易自纠的错误，就是把参数名写成中文。
    const retryPrompt = `${userPrompt}\n\n上一次输出被拒，原因：${result.reason}。请针对该原因修正后，重新输出完整 JSON（不要只输出被拒的部分）。`;
    return parseSpec(await chat(SPEC_SYSTEM_PROMPT, retryPrompt), specId, intent);
  } catch (err) {
    return { ok: false, spec: null, reason: err instanceof Error ? err.message : String(err) };
  }
}

export { renderSpecForPrompt };
