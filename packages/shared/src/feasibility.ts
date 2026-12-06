/** 段 2：可行性裁决——把「方案矩阵」的判断规则从生成代码里**上收**到平台侧。
 *
 *  此前这段逻辑藏在 few-shot 生成的 SQL 里：PLANS 数组硬编码在代码串中，规则（组内 OR、
 *  组间 AND、趋势需高频、覆盖比例）与业务语义一起进了沙箱。后果有三：
 *  1. **审阅者读不到**——人能审的只有规格，判断规则本身在代码里，等于没有可审的对象；
 *  2. **复现不了**——同一问题两次生成，方案集合可能不同，「可行性」成了随机量；
 *  3. **判不了不可行就先花钱**——只有跑完代码才知道算不出来，而 PRD 要求不可行时**不生成代码**。
 *
 *  上收之后：方案集是**声明**（PlanSet，人能读、能改、能落库），判断规则是本文件的纯函数，
 *  证据由一次平台自有的探针查询取（只回聚合数，不回明细）。模型若参与，只许**声明方案**，
 *  不许写聚合 SQL——声明错了好改，SQL 写错了没人看得出来。
 *
 *  纯逻辑：无 IO、无 LLM、无副作用；域 1（裁决）与测试共用。探针源码在文件末尾，
 *  由 seed 脚本注册成平台自有函数制品（同样要过准入十闸）。 */

import type {
  Blocker,
  FeasibilityVerdict,
  IntentSpec,
  PlanAssessment,
  PlanSet,
  SourceAssessment,
  ValueScores,
} from './pipeline.js';

/** 探针传参形态：参数通道只接受标量，方案集以 JSON 字符串传递。
 *  长度上限同时是「方案集不该无限膨胀」的硬约束——一份方案集超过 6 个方案就不再是「能不能做」，
 *  而是一份需求清单。 */
export const PROBE_REQUEST_MAX_CHARS = 4000;
export const PROBE_MAX_PLANS = 6;
export const PROBE_MAX_GROUPS = 4;
export const PROBE_MAX_KEYWORDS = 10;

/** 平台自有探针函数的身份。域 1 按此名调用（不带版本=用最新上线版）。
 *  1.1.0：改为逐地区返回（原先每方案只回最佳地区，导致「可落地 x/y」的分母恒为 1）。 */
export const PROBE_SERVICE = { name: 'feasibility-probe', version: '1.1.0' } as const;

/** 探针返回的一行：一个方案 × 一个地区（或「无资源」占位行）。
 *  列名刻意用 snake_case 且全部落在出口的公开目录元数据白名单内（region / resource_name /
 *  provider / open_type / update_frequency）：探针结果是聚合数，不该在出口链上被当成个体标识处理，
 *  也不该因为改了列名就要改脱敏规则。 */
export interface ProbeRow {
  plan: string;
  region: string | null;
  /** 该地区该领域内、至少命中一组字段的资源数。 */
  resources: number;
  /** 各证据组命中数，与 need 等长。 */
  hits: number[];
  coreResource: string | null;
  coreProvider: string | null;
  openType: string | null;
  updateFrequency: string | null;
}

/** 方案集 → 探针入参。超限即拒：静默截断会让用户以为所有方案都被评估过了。 */
export function encodeProbeRequest(planSet: PlanSet): { ok: true; request: string } | { ok: false; reason: string } {
  if (planSet.keywords.length === 0) return { ok: false, reason: '方案集缺少领域关键词' };
  if (planSet.keywords.length > PROBE_MAX_KEYWORDS) {
    return { ok: false, reason: `领域关键词过多（上限 ${PROBE_MAX_KEYWORDS}）` };
  }
  if (planSet.plans.length === 0) return { ok: false, reason: '方案集为空' };
  if (planSet.plans.length > PROBE_MAX_PLANS) {
    return { ok: false, reason: `方案过多（上限 ${PROBE_MAX_PLANS}）：超过这个数量应拆成多轮需求` };
  }
  for (const p of planSet.plans) {
    if (!p.plan.trim()) return { ok: false, reason: '存在无名方案' };
    if (p.need.length === 0) return { ok: false, reason: `方案「${p.plan}」没有字段证据组` };
    if (p.need.length > PROBE_MAX_GROUPS) {
      return { ok: false, reason: `方案「${p.plan}」的证据组过多（上限 ${PROBE_MAX_GROUPS}）` };
    }
    if (p.need.some((g) => g.length === 0)) return { ok: false, reason: `方案「${p.plan}」有空的字段证据组` };
  }
  const request = JSON.stringify({
    keywords: planSet.keywords,
    plans: planSet.plans.map((p) => ({ plan: p.plan, need: p.need, trend: p.trend === true })),
  });
  if (request.length > PROBE_REQUEST_MAX_CHARS) {
    return { ok: false, reason: `方案集过大（${request.length} > ${PROBE_REQUEST_MAX_CHARS} 字符）` };
  }
  return { ok: true, request };
}

/** 探针结果按不可信输入收口：它跨过摆渡回来，路上的东西都不该被 `as` 一句断言吞掉。 */
export function parseProbeRows(raw: unknown): ProbeRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: ProbeRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.plan !== 'string' || !r.plan) continue;
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
    rows.push({
      plan: r.plan,
      region: str(r.region),
      resources: num(r.resources),
      hits: Array.isArray(r.hits) ? r.hits.map(num) : [],
      coreResource: str(r.resource_name),
      coreProvider: str(r.provider),
      openType: str(r.open_type),
      updateFrequency: str(r.update_frequency),
    });
  }
  return rows;
}

/** 方案集收口：模型输出按不可信输入处理。
 *
 *  与 `encodeProbeRequest` 的分工：本函数管**形状**（类型、空值、重名、超限），
 *  `encodeProbeRequest` 管**语义门槛**（组数、字符预算）——后者是最后一道，不该被前者绕过。
 *
 *  超限一律截断但**必记 note**：静默截断会让人以为所有方案都被评估过了。
 *  重名一律丢弃并记 note：探针结果按方案名归并，两个同名方案会把证据混成一份，
 *  裁决看上去更完整而实际是拼起来的。
 *
 *  这段逻辑此前只在域 1 里，且先截断再交给 encodeProbeRequest——于是那边的超限拒斥
 *  永远不会触发（截断后必然合规），等于一道死闸。移到 shared 是为了能被测试，也是因为它
 *  与 parseProbeRows 同族：都是「跨域拿回来的东西不可信」。 */
export interface PlanSetParse {
  ok: boolean;
  planSet: PlanSet | null;
  reason?: string;
  notes: string[];
}

const PLAN_NAME_MAX = 60;
const PLAN_OUT_MAX = 200;
const PLAN_WORD_MAX = 40;

export function normalizePlanSet(raw: unknown): PlanSetParse {
  const notes: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, planSet: null, reason: '方案集不是 JSON 对象', notes };
  }

  const src = raw as Record<string, unknown>;
  const asWord = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, PLAN_WORD_MAX) : '');
  const uniq = (xs: string[]): string[] => [...new Set(xs)];

  let keywords = Array.isArray(src.keywords) ? uniq(src.keywords.map(asWord)).filter(Boolean) : [];
  if (keywords.length > PROBE_MAX_KEYWORDS) {
    notes.push(`领域关键词 ${keywords.length} 个超出上限 ${PROBE_MAX_KEYWORDS}，已保留前 ${PROBE_MAX_KEYWORDS} 个`);
    keywords = keywords.slice(0, PROBE_MAX_KEYWORDS);
  }
  if (keywords.length === 0) return { ok: false, planSet: null, reason: '模型没有给出领域关键词', notes };

  const plansRaw = Array.isArray(src.plans) ? src.plans : [];
  const seen = new Set<string>();
  const plans: PlanSet['plans'] = [];
  let dup = 0;
  let noOut = 0;

  for (const item of plansRaw) {
    const p = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const name = typeof p.plan === 'string' ? p.plan.trim().slice(0, PLAN_NAME_MAX) : '';
    if (!name) continue;
    if (seen.has(name)) {
      dup += 1;
      continue;
    }
    let need = Array.isArray(p.need)
      ? p.need
          .filter((g): g is unknown[] => Array.isArray(g))
          .map((g) => uniq(g.map(asWord)).filter(Boolean))
          .filter((g) => g.length > 0)
      : [];
    if (need.length === 0) continue;
    if (need.length > PROBE_MAX_GROUPS) {
      notes.push(`方案「${name}」有 ${need.length} 组证据，超出上限 ${PROBE_MAX_GROUPS}，已保留前 ${PROBE_MAX_GROUPS} 组`);
      need = need.slice(0, PROBE_MAX_GROUPS);
    }
    let out = typeof p.out === 'string' ? p.out.trim().slice(0, PLAN_OUT_MAX) : '';
    if (!out) {
      out = name; // 缺说明不丢方案：证据组才是评估依据，说明只是给人看的
      noOut += 1;
    }
    seen.add(name);
    plans.push({ plan: name, need, out, ...(p.trend === true ? { trend: true } : {}) });
  }

  if (dup > 0) notes.push(`丢弃 ${dup} 个重名方案：探针结果按方案名归并，重名会把两份证据混成一份`);
  if (noOut > 0) notes.push(`${noOut} 个方案缺少「能算出什么」的说明，已暂用方案名代替`);
  if (plans.length === 0) return { ok: false, planSet: null, reason: '未解析出任何可评估的分析方案', notes };
  if (plans.length > PROBE_MAX_PLANS) {
    notes.push(`方案 ${plans.length} 个超出上限 ${PROBE_MAX_PLANS}，已保留前 ${PROBE_MAX_PLANS} 个`);
    plans.length = PROBE_MAX_PLANS;
  }

  return { ok: true, planSet: { keywords, plans }, notes };
}

const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);
const ratio = (a: number, b: number): number => (b > 0 ? clamp01(a / b) : 0);

/** 年度/不定期数据支撑不起趋势结论——这条规则原本写在生成代码里（`['每年','不定期'].indexOf`），
 *  现在成为平台常量：改规则不必重新生成代码，也不会因模型发挥而变化。 */
const LOW_FREQUENCY = ['每年', '不定期'];

export interface AssessInput {
  intent: IntentSpec;
  planSet: PlanSet;
  rows: ProbeRow[];
  /** 探针是否真的跑成了。false 时产出 decision='unknown'，绝不产出 viable。 */
  probed: boolean;
  probedNote?: string;
  /** 方案集被收口时的改动说明，原样带回裁决（见 normalizePlanSet）。 */
  declarationNotes?: string[];
}

/** 逐方案评估。规则全部可回溯到具体字段命中数，不接受「模型觉得可用」。 */
export function assessPlans(planSet: PlanSet, rows: ProbeRow[]): PlanAssessment[] {
  return planSet.plans.map((p) => {
    const mine = rows.filter((r) => r.plan === p.plan);
    // 占位行（region=null、resources=0）表示该领域在目录里没有任何承载资源。
    const real = mine.filter((r) => r.region !== null);
    const regions = real.length;
    const landableRows = real.filter((r) => p.need.every((_, i) => (r.hits[i] ?? 0) > 0));
    const best = (landableRows.length ? landableRows : real).slice().sort((a, b) => b.resources - a.resources)[0] ?? null;

    const missing: string[] = [];
    const blockers: Blocker[] = [];

    if (regions === 0) {
      blockers.push({ kind: 'access', detail: '目录中不存在承载该领域字段的资源，无法取数' });
    } else if (landableRows.length === 0) {
      const lacked = p.need.map((g, i) => ((best?.hits[i] ?? 0) > 0 ? null : g[0])).filter((x): x is string => x !== null);
      missing.push(...lacked);
      blockers.push({
        kind: 'outcome',
        detail: `资源存在，但字段证据不齐（缺：${lacked.join('、') || '核心字段'}），该结论算不出来`,
      });
    } else if (best) {
      // 只在方案可落地时才判时效：连字段都不齐，谈更新频率没有意义。
      const freq = best.updateFrequency;
      if (p.trend && (freq === null || LOW_FREQUENCY.includes(freq))) {
        missing.push(`高频更新数据（现为${freq ?? '未知'}，支撑不了趋势结论）`);
      }
    }

    return {
      plan: p.plan,
      out: p.out,
      landableRegions: landableRows.length,
      regions,
      ratio: ratio(landableRows.length, regions),
      bestRegion: best?.region ?? null,
      coreResource: best?.coreResource ?? null,
      openType: best?.openType ?? null,
      updateFrequency: best?.updateFrequency ?? null,
      missing,
      blockers,
    };
  });
}

/** 把逐方案评估收成一段裁决。
 *
 *  四个分数不是装饰：`dataSupport` 回答「有几个方案真能算」，`coverage` 回答「覆盖多少地区」，
 *  `actionability` 回答「能不能指出去申请哪份数据」，`complianceRisk` 回答「这么做有多危险」。
 *  缺了 dataSupport 就只剩「看着挺全」的印象分。 */
export function assessFeasibility(input: AssessInput): FeasibilityVerdict {
  const { intent, planSet, rows, probed } = input;
  const plans = assessPlans(planSet, rows);

  const sources: SourceAssessment[] = plans.map((p) => ({
    resourceName: p.coreResource ?? `（无）${p.plan}`,
    grade: p.landableRegions > 0 ? (p.missing.length === 0 ? 'primary' : 'corroborating') : 'unusable',
    hasIdentityKey: false, // 目录元数据不含个体级主键；这里如实写 false，不猜
    hasOutcomeField: p.landableRegions > 0,
    accessType: p.openType === '受限开放' ? 'restricted' : 'public',
    estimatedRows: null,
    reasons: [
      `可落地 ${p.landableRegions}/${p.regions} 个地区`,
      ...(p.coreResource ? [`核心资源：${p.coreResource}`] : []),
      ...p.missing.map((m) => `缺口：${m}`),
      ...p.blockers.map((b) => `阻断(${b.kind})：${b.detail}`),
    ],
  }));

  const blockers = plans.flatMap((p) => p.blockers);
  const missing = plans.flatMap((p) => p.missing.map((m) => `${p.plan}：${m}`));

  const landablePlans = plans.filter((p) => p.landableRegions > 0).length;
  const withCore = plans.filter((p) => p.coreResource !== null).length;
  const totalRegions = plans.reduce((s, p) => s + p.regions, 0);
  const landableRegions = plans.reduce((s, p) => s + p.landableRegions, 0);

  // 合规风险不靠模型打分：它由用途与主体粒度决定，这两项都已由人确认（FR-601）。
  const restricted = sources.filter((s) => s.accessType === 'restricted').length;
  let risk = intent.usage === 'external-attestation' ? 0.9 : intent.usage === 'demonstration' ? 0.3 : 0.2;
  if (intent.subject.kind === 'person') risk += 0.3;
  risk += Math.min(0.3, restricted * 0.1);
  const scores: ValueScores = {
    dataSupport: ratio(landablePlans, plans.length),
    coverage: ratio(landableRegions, totalRegions),
    actionability: ratio(withCore, plans.length),
    complianceRisk: clamp01(Number(risk.toFixed(2))),
  };

  let decision: FeasibilityVerdict['decision'];
  if (!probed) decision = 'unknown';
  else if (landablePlans === 0) decision = 'infeasible';
  else if (landablePlans < plans.length) decision = 'partial';
  else decision = 'viable';
  // legal 类阻断无法用工程手段解决，优先级高于「看着可行」。
  if (decision !== 'unknown' && blockers.some((b) => b.kind === 'legal')) decision = 'infeasible';

  return {
    intentId: intent.id,
    sources,
    coverageRatio: scores.coverage,
    missing,
    blockers,
    scores,
    decision,
    plans,
    probed,
    usageBasis: intent.usageSource ?? 'human',
    usageScope: intent.usage,
    ...(intent.usageSource === 'default' && intent.usagePolicyId ? { usagePolicyId: intent.usagePolicyId } : {}),
    ...(input.probedNote ? { probedNote: input.probedNote } : {}),
    ...(input.declarationNotes?.length ? { declarationNotes: input.declarationNotes } : {}),
  };
}

/** 裁决 → 段 3 提示词的一段。只把**可落地**的方案交给规格生成：
 *  把不可行的方案也写进规格，等于让代码去算一个已经知道算不出来的东西。 */
export function renderVerdictForPrompt(verdict: FeasibilityVerdict): string {
  const plans = verdict.plans ?? [];
  const landable = plans.filter((p) => p.landableRegions > 0);
  if (landable.length === 0) return '';
  const lines = [
    '可行性裁决（已由平台探针核实，规格只允许覆盖可落地方案）：',
    ...landable.map(
      (p) =>
        `  - ${p.plan}：可落地 ${p.landableRegions}/${p.regions} 个地区；核心数据 ${p.coreResource ?? '未知'}` +
        `${p.openType ? `（${p.openType}）` : ''}${p.updateFrequency ? `，更新频率 ${p.updateFrequency}` : ''}` +
        `${p.missing.length ? `；缺口 ${p.missing.join('、')}` : ''}`,
    ),
    ...(plans.length > landable.length
      ? [`  - 已排除（不可落地）：${plans.filter((p) => p.landableRegions === 0).map((p) => p.plan).join('、')}`]
      : []),
  ];
  return lines.join('\n');
}

/** 探针源码（平台自有，不经模型生成）。
 *
 *  为什么它是常量而不是生成物：判定规则是**平台逻辑**，必须可审、可复现、可版本化。
 *  它走与用户函数完全相同的通道与闸门（签名投递 → 准入 → 沙箱），
 *  只回聚合数、不回明细，两个方案 × 两次查询落在 A3 的 32 次预算内。 */
export const PROBE_CODE = [
  "import { db, params } from '@barbican/cap';",
  '// 入参由平台构造（唯一写入方）；此处只做形态兜底，不做业务判断。',
  'const req = JSON.parse(params.request);',
  'const keywords = req.keywords;',
  'const plans = req.plans;',
  "const kwWhere = keywords.map(() => 'resource_name LIKE ?').join(' OR ');",
  "const kwArgs = keywords.map((k) => '%' + k + '%');",
  "const like = (f) => '(' + f.map(() => 'field_list LIKE ?').join(' OR ') + ')';",
  "const args = (f) => f.map((k) => '%' + k + '%');",
  'const flat = (arr) => arr.reduce((a, b) => a.concat(b), []);',
  'const out = [];',
  'for (const p of plans) {',
  '  const need = p.need;',
  '  const needArgs = flat(need.map(args));',
  "  const groups = need.map((g, i) => 'SUM(CASE WHEN ' + like(g) + ' THEN 1 ELSE 0 END) AS g' + i).join(', ');",
  '  const rows = await db.query(',
  "    'SELECT region, COUNT(*) AS resources, ' + groups + ' FROM gov_resources WHERE (' + kwWhere + ') AND (' +",
  "      need.map((g) => like(g)).join(' OR ') + ') GROUP BY region LIMIT 50',",
  '    needArgs.concat(kwArgs, needArgs),',
  '  );',
  '  if (!rows.length) {',
  '    // 占位行：该领域在目录里没有任何承载资源。空数组会被读成「没查」，占位行说明「查了，没有」。',
  "    out.push({ plan: p.plan, region: null, resources: 0, hits: need.map(() => 0), resource_name: null, provider: null, open_type: null, update_frequency: null });",
  '    continue;',
  '  }',
  '  const okRows = rows.filter((r) => need.every((g, i) => Number(r[\'g\' + i]) > 0));',
  '  const best = (okRows.length ? okRows : rows).slice().sort((a, b) => Number(b.resources) - Number(a.resources))[0];',
  '  const allKeys = flat(need);',
  "  const score = allKeys.map(() => '(CASE WHEN field_list LIKE ? THEN 1 ELSE 0 END)').join(' + ');",
  '  const core = (await db.query(',
  "    'SELECT resource_name, provider, open_type_desc, update_frequency FROM gov_resources WHERE region = ? AND (' +",
  "      kwWhere + ') AND (' + like(allKeys) + ') ORDER BY (' + score + ') DESC, data_volume DESC LIMIT 1',",
  '    [best.region].concat(kwArgs, args(allKeys), args(allKeys)),',
  '  ))[0];',
  '  // 逐地区返回：可落地比例的分母必须是「有资源的地区数」，不是「最佳地区那 1 个」。',
  '  // 核心资源只挂在最佳地区那行——每个地区都去查一次核心资源会把查询数推过任务预算。',
  '  for (const r of rows) {',
  '    const isBest = r.region === best.region;',
  '    out.push({',
  '      plan: p.plan,',
  '      region: r.region,',
  '      resources: Number(r.resources),',
  '      hits: need.map((g, i) => Number(r[\'g\' + i])),',
  '      resource_name: isBest && core ? core.resource_name : null,',
  '      provider: isBest && core ? core.provider : null,',
  '      open_type: isBest && core ? core.open_type_desc : null,',
  '      update_frequency: isBest && core ? core.update_frequency : null,',
  '    });',
  '  }',
  '}',
  'export default out;',
].join('\n');
