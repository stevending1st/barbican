// 段 2 可行性裁决回归（FR-602）：把「方案矩阵」的判断规则从生成代码里上收后，
// 规则必须逐条可测——上收的意义就在这里，藏在 SQL 里时这些规则根本没法测。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
import {
  assessFeasibility,
  assessPlans,
  encodeProbeRequest,
  parseProbeRows,
  renderVerdictForPrompt,
  type IntentSpec,
  type PlanSet,
  type ProbeRow,
} from '@barbican/shared';

let pass = 0;
const failures: string[] = [];
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) pass += 1;
  else failures.push(`${name}${detail ? `：${detail}` : ''}`);
};

const intent = (over: Partial<IntentSpec> = {}): IntentSpec => ({
  id: 'intent-test',
  raw: '我是进口商，哪个地方的生意好做？',
  subject: { kind: 'region', identityFactors: [] },
  objective: '判断哪个地区的进出口生意更好做',
  outputForm: 'ranking',
  usage: 'internal-decision',
  constraints: [],
  ...over,
});

const planSet: PlanSet = {
  keywords: ['进出口'],
  plans: [
    { plan: '规模对比', need: [['金额', '进出口']], out: '各地规模位次' },
    { plan: '趋势', need: [['金额'], ['月份']], out: '月度走势', trend: true },
  ],
};

const row = (over: Partial<ProbeRow> = {}): ProbeRow => ({
  plan: '规模对比',
  region: '浙江省',
  resources: 10,
  hits: [10],
  coreResource: '进出口总额信息',
  coreProvider: '省商务厅',
  openType: '无条件开放',
  updateFrequency: '每月',
  ...over,
});

// ─────────── 方案集收口：非法方案集必须在出门前被拒 ───────────
{
  check('方案集 合法即编码', encodeProbeRequest(planSet).ok);
  check('方案集 无关键词被拒', !encodeProbeRequest({ keywords: [], plans: planSet.plans }).ok);
  check('方案集 空方案被拒', !encodeProbeRequest({ keywords: ['a'], plans: [] }).ok);
  check(
    '方案集 空证据组被拒',
    !encodeProbeRequest({ keywords: ['a'], plans: [{ plan: 'p', need: [], out: 'x' }] }).ok,
  );
  check(
    '方案集 空组内容被拒',
    !encodeProbeRequest({ keywords: ['a'], plans: [{ plan: 'p', need: [[]], out: 'x' }] }).ok,
  );
  const many = { keywords: ['a'], plans: Array.from({ length: 7 }, (_, i) => ({ plan: `p${i}`, need: [['x']], out: 'y' })) };
  check('方案集 方案过多被拒', !encodeProbeRequest(many).ok);
  const huge = { keywords: ['a'], plans: [{ plan: 'p', need: [Array.from({ length: 900 }, (_, i) => `keyword${i}`)], out: 'y' }] };
  check('方案集 超长被拒', !encodeProbeRequest(huge).ok);
}

// ─────────── 探针结果收口：跨摆渡回来的东西按不可信输入处理 ───────────
{
  const rows = parseProbeRows([
    { plan: 'P', region: '浙江省', resources: 3, hits: [3, 1], resource_name: 'R', provider: 'V', open_type: '无条件开放', update_frequency: '每月' },
    { plan: 'P' }, // 缺列：补空值而不是丢弃（占位行也是证据）
    { nope: 1 }, // 无 plan：丢弃
    'x',
  ]);
  check('探针结果 缺列补空', rows.length === 2, JSON.stringify(rows));
  check('探针结果 列名映射', rows[0].coreResource === 'R' && rows[0].updateFrequency === '每月', JSON.stringify(rows[0]));
  check('探针结果 非数组返回空', parseProbeRows({}).length === 0);
  check('探针结果 NaN 归零', parseProbeRows([{ plan: 'P', resources: Number.NaN }])[0].resources === 0);
}

// ─────────── 逐方案判定：规则逐条可测 ───────────
{
  const allHit = assessPlans(
    { keywords: ['k'], plans: [{ plan: 'A', need: [['金额'], ['月份']], out: 'o' }] },
    [row({ plan: 'A', hits: [5, 2] })],
  );
  check('方案 组间齐备即可落地', allHit[0].landableRegions === 1 && allHit[0].missing.length === 0, JSON.stringify(allHit[0]));

  const missingGroup = assessPlans(
    { keywords: ['k'], plans: [{ plan: 'A', need: [['金额'], ['月份']], out: 'o' }] },
    [row({ plan: 'A', hits: [5, 0] })],
  );
  check('方案 缺一组即不可落地', missingGroup[0].landableRegions === 0, JSON.stringify(missingGroup[0]));
  check('方案 缺口写明缺哪组', missingGroup[0].missing.includes('月份'), JSON.stringify(missingGroup[0].missing));
  check('方案 不可落地给 outcome 阻断', missingGroup[0].blockers.some((b) => b.kind === 'outcome'));

  const noResource = assessPlans({ keywords: ['k'], plans: [{ plan: 'A', need: [['金额']], out: 'o' }] }, [
    row({ plan: 'A', region: null, resources: 0, hits: [0], coreResource: null }),
  ]);
  check('方案 无资源地区不计入分母', noResource[0].regions === 0, JSON.stringify(noResource[0]));
  check('方案 无资源给 access 阻断', noResource[0].blockers.some((b) => b.kind === 'access'));

  const trendYearly = assessPlans({ keywords: ['k'], plans: [{ plan: 'A', need: [['金额']], out: 'o', trend: true }] }, [
    row({ plan: 'A', hits: [3], updateFrequency: '每年' }),
  ]);
  check('方案 趋势+年度=缺口高频', trendYearly[0].missing.some((m) => m.includes('高频')), JSON.stringify(trendYearly[0].missing));

  const trendMonthly = assessPlans({ keywords: ['k'], plans: [{ plan: 'A', need: [['金额']], out: 'o', trend: true }] }, [
    row({ plan: 'A', hits: [3], updateFrequency: '每月' }),
  ]);
  check('方案 趋势+月度无缺口', trendMonthly[0].missing.length === 0, JSON.stringify(trendMonthly[0].missing));

  // 非趋势方案不看更新频率：口径是「能不能算出趋势」，不是「数据能不能用」。
  const flatYearly = assessPlans({ keywords: ['k'], plans: [{ plan: 'A', need: [['金额']], out: 'o' }] }, [
    row({ plan: 'A', hits: [3], updateFrequency: '每年' }),
  ]);
  check('方案 非趋势不看频率', flatYearly[0].missing.length === 0, JSON.stringify(flatYearly[0].missing));

  // 多地区：可落地比例是逐地区判定，不是「有一个地区能算出就算整个方案能算出」。
  const multi = assessPlans({ keywords: ['k'], plans: [{ plan: 'A', need: [['金额']], out: 'o' }] }, [
    row({ plan: 'A', region: '浙江省', hits: [3] }),
    row({ plan: 'A', region: '江苏省', hits: [0] }),
    row({ plan: 'A', region: '安徽省', hits: [2] }),
  ]);
  check('方案 逐地区统计可落地数', multi[0].landableRegions === 2 && multi[0].regions === 3, JSON.stringify(multi[0]));
  check('方案 比例保留', Math.abs(multi[0].ratio - 2 / 3) < 1e-9, String(multi[0].ratio));
}

// ─────────── 裁决汇总：decision / 分数 / 阻断 ───────────
{
  const viable = assessFeasibility({
    intent: intent(),
    planSet,
    rows: [row({ plan: '规模对比', hits: [10] }), row({ plan: '趋势', hits: [4, 4], updateFrequency: '每月' })],
    probed: true,
  });
  check('裁决 全方案可落地=viable', viable.decision === 'viable', viable.decision);
  check('裁决 数据支撑=1', viable.scores.dataSupport === 1, String(viable.scores.dataSupport));
  check('裁决 可行动性=1', viable.scores.actionability === 1, String(viable.scores.actionability));

  const partial = assessFeasibility({
    intent: intent(),
    planSet,
    rows: [row({ plan: '规模对比', hits: [10] }), row({ plan: '趋势', hits: [4, 0] })],
    probed: true,
  });
  check('裁决 部分方案=partial', partial.decision === 'partial', partial.decision);
  check('裁决 数据支撑=0.5', Math.abs(partial.scores.dataSupport - 0.5) < 1e-9, String(partial.scores.dataSupport));

  const infeasible = assessFeasibility({
    intent: intent(),
    planSet,
    rows: [row({ plan: '规模对比', region: null, resources: 0, hits: [0] }), row({ plan: '趋势', region: null, resources: 0, hits: [0, 0] })],
    probed: true,
  });
  check('裁决 全不可落地=infeasible', infeasible.decision === 'infeasible', infeasible.decision);
  check('裁决 覆盖率为 0 不除零', infeasible.coverageRatio === 0, String(infeasible.coverageRatio));

  // 探针没跑成 ≠ 可行：这是本层最重要的一条，和出口侧「空结果≠核对通过」同源。
  const unknown = assessFeasibility({ intent: intent(), planSet, rows: [], probed: false, probedNote: '探针超时' });
  check('裁决 未探针=unknown', unknown.decision === 'unknown', unknown.decision);
  check('裁决 未探针带原因', unknown.probedNote === '探针超时');

  const legal = assessFeasibility({
    intent: intent(),
    planSet,
    rows: [row({ plan: '规模对比', hits: [1] }), row({ plan: '趋势', hits: [1, 1] })],
    probed: true,
  });
  check('裁决 无 legal 阻断时不受影响', legal.decision === 'viable', legal.decision);

  // 合规风险：用途最危险，个体主体次之，受限数据再叠加——都不靠模型打分。
  const risky = assessFeasibility({
    intent: intent({ usage: 'external-attestation', subject: { kind: 'person', identityFactors: ['idCard'] } }),
    planSet,
    rows: [row({ hits: [1], openType: '受限开放', plan: '规模对比' }), row({ plan: '趋势', hits: [1, 1] })],
    probed: true,
  });
  check('裁决 对外出证+个人风险高', risky.scores.complianceRisk >= 1, String(risky.scores.complianceRisk));

  const safe = assessFeasibility({ intent: intent({ usage: 'demonstration' }), planSet, rows: [row({ plan: '规模对比' }), row({ plan: '趋势', hits: [1, 1] })], probed: true });
  check('裁决 演示用途风险较低', safe.scores.complianceRisk < risky.scores.complianceRisk, `${safe.scores.complianceRisk} vs ${risky.scores.complianceRisk}`);

  check('裁决 保留逐方案明细', (partial.plans ?? []).length === 2);
  check('裁决 sources 与方案同数', partial.sources.length === 2);
  check('裁决 不可用来源标 unusable', (partial.sources[1].grade === 'unusable') === (partial.plans?.[1].landableRegions === 0));
}

// ─────────── 裁决 → 段 3 提示词：只给可落地方案 ───────────
{
  const v = assessFeasibility({
    intent: intent(),
    planSet,
    rows: [row({ plan: '规模对比', hits: [10] }), row({ plan: '趋势', hits: [4, 0] })],
    probed: true,
  });
  const block = renderVerdictForPrompt(v);
  check('提示词 含可落地方案', block.includes('规模对比'), block);
  check('提示词 排除不可落地方案', !block.includes('趋势：可落地') && block.includes('已排除'), block);

  const none = assessFeasibility({ intent: intent(), planSet, rows: [], probed: false });
  check('提示词 无结论时为空', renderVerdictForPrompt(none) === '');
}

console.log(`\n可行性裁决：通过 ${pass} 项，失败 ${failures.length} 项`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
