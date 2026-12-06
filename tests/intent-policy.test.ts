// 意图策略的生效值解析（apps/scout/lib/intent-policy.ts）。
// 重点不在「能读出配置」，而在三处不变量：
//   ① 未配置时落到代码缺省，且不误报告警；② 配置了就必须生效；
//   ③ 配置写错时从严回落并**明确报警**——静默回落等于配置失效而无人知。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
import { ASK_USAGE_POLICY, BALANCED_INTENT_POLICY, STRICT_INTENT_POLICY } from '@barbican/shared';
import { resolveIntentPolicy } from '../apps/scout/lib/intent-policy.ts';

let pass = 0;
const failures: string[] = [];
const check = (name: string, condition: boolean, detail?: string): void => {
  if (condition) pass += 1;
  else failures.push(detail ? `${name} —— ${detail}` : name);
};

// 未配置：落到代码缺省（最严），不告警——这是正常状态，告警会天天响。
const none = resolveIntentPolicy(undefined);
check('未配置 → 最严口径', none.id === STRICT_INTENT_POLICY.id, none.id);
check('未配置 → 来源标 fallback', none.source === 'fallback', none.source);
check('未配置 → 不告警', none.warning === undefined, none.warning);

// 空串视同未配置（.env 里写了 key 但没给值，是最常见的手误形态）。
check('空串 → 视同未配置', resolveIntentPolicy('   ').id === STRICT_INTENT_POLICY.id);

// 三套预置都必须能被选中，且选中的就是那一套。
for (const preset of [STRICT_INTENT_POLICY, BALANCED_INTENT_POLICY, ASK_USAGE_POLICY]) {
  const r = resolveIntentPolicy(preset.id);
  check(`配置 ${preset.id} → 生效`, r.id === preset.id && r.defaultUsage === preset.defaultUsage, `${r.id}/${r.defaultUsage}`);
  check(`配置 ${preset.id} → 来源标 env`, r.source === 'env', r.source);
  check(`配置 ${preset.id} → 不告警`, r.warning === undefined);
}

// 大小写与空白不该影响结果：配置文件里写成 Strict 是常事。
check('大小写不敏感', resolveIntentPolicy('  Balanced ').id === BALANCED_INTENT_POLICY.id);

// 非法值：从严回落 + 显式告警。猜一个中间档比从严更危险——
// 部署方以为放宽了，实际风险被悄悄调低。
const typo = resolveIntentPolicy('lenient');
check('非法值 → 回落最严', typo.id === STRICT_INTENT_POLICY.id && typo.defaultUsage === 'external-attestation', `${typo.id}/${typo.defaultUsage}`);
check('非法值 → 必须告警', typeof typo.warning === 'string' && typo.warning.length > 0, typo.warning);
check('非法值 → 告警里回显原始输入', Boolean(typo.warning?.includes('lenient')), typo.warning);
check('非法值 → 告警里列出可选项', Boolean(typo.warning?.includes('balanced')) && Boolean(typo.warning?.includes('ask')), typo.warning);
check('非法值 → 来源仍标 fallback', typo.source === 'fallback', typo.source);

const summary = failures.length === 0;
console.log(`策略解析测试通过 ${pass} 项`);
if (!summary) {
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exitCode = 1;
}
