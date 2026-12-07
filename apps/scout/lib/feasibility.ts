/** 段 2 在域 1 的落地：声明方案集 → 调平台探针 → 收成裁决。
 *
 *  三域约束下的做法：方案集与判断规则都在域 1（外网），**取证据**必须进域 3。所以探针走
 *  与用户函数完全相同的通道——签名投递 .call.json、城门验签、瓮城执行、结果落 tmp/results。
 *  域 1 只读聚合结果（每方案每地区的字段命中数与核心资源），拿不到任何明细行。
 *
 *  为什么不把探针写成「直接查库」：域 1 一旦能查库，三域隔离就只剩一句口号。
 *
 *  探针失败不阻断流程，但**绝不冒充通过**：裁决记 `decision='unknown'` 与 `probed=false`，
 *  界面照实展示「本次未做可行性裁决」。这与出口侧「空结果 columnsVerified=false」是同一条原则。 */

import {
  assessFeasibility,
  encodeProbeRequest,
  normalizePlanSet,
  parseProbeRows,
  PROBE_SERVICE,
  type CallEnvelope,
  type FeasibilityVerdict,
  type IntentSpec,
  type PlanSet,
} from '@barbican/shared';
import { chatComplete, resolveLlm } from './llm';
import type { LlmOverride } from './llm-config';
import { extractJsonObject } from './json';
import { REAL_DATA_BLOCK } from './real-data';
import { readOutcome } from './result-store';
import { signAndDeliverCall } from './sign-deliver';
import { renderCatalogForPrompt, type CatalogRow } from '@barbican/shared';

/** 探针等待上限：城门 watch + 验签 + 沙箱执行通常 0.5~1.5s。
 *  给到 8s 是为了容忍首次路由编译/GC 停顿；超时按「未执行」处理，不重试——
 *  重试会把一次疑问变成两次摆渡，用户等的是答案，不是探针的重试日志。
 *  导出供数据侦察（catalog.ts）共用同一等待口径。 */
export const PROBE_TIMEOUT_MS = 8000;
export const POLL_MS = 120;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const log = (...args: unknown[]): void => console.log('[斥候]', ...args);

/** 方案声明提示词：只允许声明，不允许写 SQL。
 *  模型写聚合 SQL 时，规则（组内 OR / 组间 AND / 趋势需高频）就漂进代码里了；
 *  声明方案则是可读、可改、可复现的数据。 */
export const PLAN_SYSTEM_PROMPT = [
  '你是可行性分析方案设计器。把用户想得到的结论，拆成若干「可被数据目录验证的分析方案」，只输出 JSON。',
  '输出字段：',
  '{',
  '  "keywords": ["用于匹配资源名的领域词"],',
  '  "plans": [{ "plan": "方案名", "need": [["组内任一字段","同义字段"],["另一组必需字段"]], "out": "这个方案能算出什么", "trend": false }]',
  '}',
  '规则：',
  '1. need 是「必需的字段证据组」：组内任一字段命中即可，组间必须齐备。一个结论一般 1~3 组。',
  '2. 字段词要写成数据目录里可能出现的业务词（如「金额」「月份」「通关时长」），不要写 SQL 表达式。',
  '   若下方给出了目录检索结果，字段词优先从这些真实条目的「字段」清单与摘录中选取，',
  '   并在 out 里点明依据哪份资源（如「依据《××数据》」）；没有检索结果时才按业务常识拟词。',
  '3. trend=true 仅用于时间序列/趋势类方案（它需要高频更新数据支撑）。',
  '4. 至多 6 个方案；只写能回答用户问题的方案，不要凑数。检索结果里找不到承载资源的结论不要写成方案。',
  '5. 不要输出 SQL、不要解释。',
].join('\n');

/** mock 演示方案的单一来源：与 few-shot 里那份矩阵同源同义，但形态是声明而非代码。 */
const EXPORT_PLAN_SET: PlanSet = {
  keywords: ['进出口', '外贸', '海关', '口岸', '报关', '跨境', '通关', '贸易'],
  plans: [
    { plan: '区域进出口规模对比', need: [['金额', '进出口', '总额', '货值']], out: '各地进出口总额与规模位次' },
    {
      plan: '进出口趋势与季节性',
      need: [
        ['金额', '进出口', '总额'],
        ['月份', '月度', '统计期', '季度'],
      ],
      out: '月度走势、旺季月份、同比',
      trend: true,
    },
    {
      plan: '商品结构与市场匹配',
      need: [
        ['金额', '进出口'],
        ['商品', '品类', '税号', '商品编码'],
      ],
      out: '主要品类占比与目标市场',
    },
    {
      plan: '通关时效瓶颈',
      need: [
        ['通关', '放行', '查验'],
        ['时长', '时效', '天数', '耗时'],
      ],
      out: '平均通关时长与卡点环节',
    },
    { plan: '口岸物流承载', need: [['吞吐', '集装箱', '货运量', '船舶']], out: '口岸吞吐与运力分布' },
    {
      plan: '外贸企业集聚与信用',
      need: [
        ['企业', '纳税人', '市场主体'],
        ['信用', '失信', '异常', '资质'],
      ],
      out: '外贸企业数量与失信占比',
    },
  ],
};

/** 方案集的收口在 shared（`normalizePlanSet`）：它要能被单元测试直接覆盖，
 *  也要和 `parseProbeRows` 放在一起——两者都是「跨域拿回来的东西不可信」。 */

/** 「目录里确实没有」的演示夹具：用来演练**不可行**这条路径。
 *  为什么需要它：只演示「可行」的产品，等于把最需要解释的判断藏起来——
 *  能不能说清「这件事做不了、因为缺哪份数据」，才是裁决段的价值所在。
 *  关键词按 demo.db 实测选取（稀土/区块链/光刻机/虚拟货币 在目录中均无资源）。 */
const NO_DATA_PLAN_SET: PlanSet = {
  keywords: ['稀土', '区块链', '光刻机', '虚拟货币'],
  plans: [
    {
      plan: '配额执行情况核查',
      need: [
        ['配额', '指标', '许可'],
        ['企业', '纳税人', '市场主体'],
      ],
      out: '按企业核对配额执行与超采情况',
    },
    {
      plan: '出口流向追溯',
      need: [
        ['出口', '报关', '海关'],
        ['流向', '目的地', '国别'],
      ],
      out: '出口流向与目的地分布',
    },
  ],
};

/** 演示用关键词 → 方案集。真实模型路径不经过这里（见 declarePlanSet）。
 *  导出供数据侦察（catalog.ts）复用：mock 模式没有自由文本补全能力，
 *  检索词直接取夹具方案集的领域关键词——它们本来就是按 demo.db 实测选的。 */
export const MOCK_PLAN_SETS: { keywords: RegExp; planSet: PlanSet }[] = [
  { keywords: /稀土|区块链|光刻机|虚拟货币/, planSet: NO_DATA_PLAN_SET },
  { keywords: /进出口|进口|出口|外贸|海关|口岸|报关|跨境|通关|贸易/, planSet: EXPORT_PLAN_SET },
];

/** 声明方案集。mock 走目录夹具（只覆盖演示问题），真实模型走受限 JSON 生成。
 *  真实路径的三个已知失败形态都在 shared 的收口里处理并记 note：
 *  一次给太多方案、给重名方案、忘写「能算出什么」。 */
export interface PlanDeclaration {
  planSet: PlanSet | null;
  notes: string[];
  reason?: string;
}

export async function declarePlanSet(
  question: string,
  override?: LlmOverride,
  /** 数据侦察取回的相关条目（renderCatalogForPrompt）。给了就要求方案落在真实资源上。 */
  catalogBlock?: string,
): Promise<PlanDeclaration> {
  const llm = resolveLlm(override);
  if (llm.provider === 'mock') {
    const fixture = MOCK_PLAN_SETS.find((f) => f.keywords.test(question));
    return fixture ? { planSet: fixture.planSet, notes: [] } : { planSet: null, notes: [] };
  }
  try {
    const userPrompt = [
      `用户问题：${question}`,
      REAL_DATA_BLOCK,
      ...(catalogBlock ? ['', catalogBlock, ''] : []),
      ...(catalogBlock ? ['以上条目是库里实际存在的数据；方案必须落在这些条目上，不要假设存在清单之外的数据。',
        '有明细快照（resource_data 有该 source_code 的行）承载的方案优先声明为「基于真实明细的聚合」，',
        '只有目录条目没有快照的方案才声明为「数据获取/授权路线」。'] : []),
      '只输出 JSON：',
    ].join('\n');
    const raw = await chatComplete(PLAN_SYSTEM_PROMPT, userPrompt, override);
    const parsed = extractJsonObject(raw);
    if (!parsed) return { planSet: null, notes: [], reason: '模型返回的不是合法 JSON' };
    const normalized = normalizePlanSet(parsed);
    return { planSet: normalized.planSet, notes: normalized.notes, reason: normalized.reason };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log(`方案集声明失败：${reason}`);
    return { planSet: null, notes: [], reason: `方案集声明失败：${reason}` };
  }
}

export interface ProbeResult {
  ok: boolean;
  rows: ReturnType<typeof parseProbeRows>;
  reason?: string;
}

/** 调平台探针：签名投递后等结果文件。域 1 只拿到聚合行，拿不到明细。
 *  导出供 `scripts/check-declare.ts` 做真实模型路径的体检（诊断脚本，非生产调用方）。 */
export async function runProbe(request: string): Promise<ProbeResult> {
  let taskId: string;
  try {
    const envelope: CallEnvelope = {
      kind: 'call',
      service: PROBE_SERVICE.name,
      version: PROBE_SERVICE.version,
      params: { request },
    };
    taskId = signAndDeliverCall(envelope).taskId;
  } catch (err) {
    return { ok: false, rows: [], reason: `探针投递失败：${err instanceof Error ? err.message : String(err)}` };
  }

  const deadline = Date.now() + PROBE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const outcome = readOutcome(taskId);
    if (outcome) {
      if (!outcome.ok) return { ok: false, rows: [], reason: `探针执行失败（${outcome.code}）：${outcome.message}` };
      return { ok: true, rows: parseProbeRows(outcome.rows) };
    }
    await sleep(POLL_MS);
  }
  return { ok: false, rows: [], reason: `探针超时（${PROBE_TIMEOUT_MS}ms）未返回结果` };
}

export interface FeasibilityOutcome {
  verdict: FeasibilityVerdict;
  /** 方案集为空（无法声明）时也是 true——「没做」与「做了但不懂」要分开说。 */
  planSet: PlanSet | null;
  /** 方案集被收口时的改动（截断/去重/兜底），随裁决带回界面。 */
  notes: string[];
}

/** 段 2 主入口。永不抛错：裁决失败是一种需要如实上报的结果，不是异常。
 *  catalog：段 1.5 数据侦察的结果。检索成功时方案声明带真实条目；失败/空命中时
 *  降级为「仅凭表结构」，原因写进裁决备注——降级要留痕，不能静默。 */
export async function runFeasibility(
  question: string,
  intent: IntentSpec,
  override?: LlmOverride,
  catalog?: { ok: boolean; rows: CatalogRow[]; reason?: string },
): Promise<FeasibilityOutcome> {
  const catalogBlock = catalog?.ok && catalog.rows.length > 0 ? renderCatalogForPrompt(catalog.rows) : undefined;
  const declaration = await declarePlanSet(question, override, catalogBlock);
  const notes = [...declaration.notes];
  if (catalog && !catalog.ok && catalog.reason) {
    notes.push(`数据侦察未完成：${catalog.reason}（方案按表结构常识声明，未经真实条目校准）`);
  }
  const planSet = declaration.planSet;
  if (!planSet) {
    // 单表统计类问题没有「方案」可拆，不需要探针；但要说清「没做」而不是「通过」。
    return {
      planSet: null,
      notes,
      verdict: assessFeasibility({
        intent,
        planSet: { keywords: [], plans: [] },
        rows: [],
        probed: false,
        probedNote: declaration.reason ?? '本次未拆出分析方案（非分析型问题），未做可行性裁决',
      }),
    };
  }

  const encoded = encodeProbeRequest(planSet);
  if (!encoded.ok) {
    return {
      planSet,
      notes,
      verdict: assessFeasibility({
        intent,
        planSet,
        rows: [],
        probed: false,
        probedNote: `方案集不可用：${encoded.reason}`,
        declarationNotes: notes,
      }),
    };
  }

  const probe = await runProbe(encoded.request);
  if (!probe.ok) {
    log(`可行性探针未完成：${probe.reason}`);
    return {
      planSet,
      notes,
      verdict: assessFeasibility({
        intent,
        planSet,
        rows: [],
        probed: false,
        probedNote: probe.reason ?? '探针未返回结果',
        declarationNotes: notes,
      }),
    };
  }

  const verdict = assessFeasibility({
    intent,
    planSet,
    rows: probe.rows,
    probed: true,
    declarationNotes: notes,
  });
  log(
    `可行性裁决：${verdict.decision}（可落地方案 ${verdict.plans?.filter((p) => p.landableRegions > 0).length ?? 0}/${verdict.plans?.length ?? 0}）`,
  );
  return { verdict, planSet, notes };
}
