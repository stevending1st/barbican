/** 意图策略的**生效值解析**：把「未指定用途时怎么办」交给部署方配置。
 *
 *  这一段存在的理由：缺省用途是合规口径与责任归属的设定，属于部署方的风险判断。
 *  把它写成代码里的常量，等于替所有部署方做同一个决定——默认宽松就是系统替人降风险，
 *  默认严格就是把「个人对象一律不做」硬编进产品。两种都不该由代码单方面定。
 *
 *  纯函数，配置从环境变量传入（默认读 process.env），便于在测试里注入。
 */

import {
  ASK_USAGE_POLICY,
  BALANCED_INTENT_POLICY,
  FALLBACK_INTENT_POLICY,
  STRICT_INTENT_POLICY,
  type IntentPolicy,
} from '@barbican/shared';

/** 环境变量名。值取 strict | balanced | ask。 */
export const USAGE_POLICY_ENV = 'SCOUT_USAGE_POLICY';

const PRESETS: Record<string, IntentPolicy> = {
  [STRICT_INTENT_POLICY.id]: STRICT_INTENT_POLICY,
  [BALANCED_INTENT_POLICY.id]: BALANCED_INTENT_POLICY,
  [ASK_USAGE_POLICY.id]: ASK_USAGE_POLICY,
};

export interface ResolvedIntentPolicy extends IntentPolicy {
  /** env=按配置生效；fallback=未配置或配置非法，落到代码缺省。 */
  source: 'env' | 'fallback';
  /** 配置非法时的说明。**必须显示出来**：静默回落等于配置失效而无人知，
   *  部署方以为设了「常规」，实际一直按最严判，比不设配置更误导。 */
  warning?: string;
}

/** 解析环境变量为生效策略。未配置 → 代码缺省（不告警，这是正常状态）。 */
export function resolveIntentPolicy(raw: string | undefined = process.env[USAGE_POLICY_ENV]): ResolvedIntentPolicy {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return { ...FALLBACK_INTENT_POLICY, source: 'fallback' };

  const preset = PRESETS[value];
  if (preset) return { ...preset, source: 'env' };

  // 非法值一律回落最严，不猜：配置写错时，猜一个中间档比从严更危险。
  return {
    ...STRICT_INTENT_POLICY,
    source: 'fallback',
    warning: `${USAGE_POLICY_ENV}="${raw}" 不是已知策略（可选 ${Object.keys(PRESETS).join(' / ')}），已按最严口径运行`,
  };
}

/** 界面与留痕用的一句话摘要：说清「按什么口径」+「这套口径从哪来」。 */
export function describePolicy(policy: ResolvedIntentPolicy): string {
  const origin = policy.source === 'env' ? `${USAGE_POLICY_ENV} 配置` : '内置缺省';
  return `${policy.label}（${origin}）`;
}
