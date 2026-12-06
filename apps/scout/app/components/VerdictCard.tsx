'use client';

/** 可行性裁决卡（FR-602）：把「这个需求能不能做」摊开给人看。
 *
 *  为什么不是一行「可行/不可行」的结论：结论本身没有可争辩的空间，人需要看到的是
 *  **哪一条算不出来、缺哪组字段、要去申请哪份数据**。所以逐方案列出可落地比例、
 *  核心资源、缺口与阻断，再把四个分数并列——分数的作用是让人能比较，而不是让人相信。
 *
 *  探针没跑成时显示「未裁决」而不是「可行」：与出口侧「空结果≠核对通过」同一条原则，
 *  不把「不知道」说成「可以」。 */
import { Alert, Button, Tag, Tooltip } from 'antd';
import { USAGE_SCOPE_LABELS, type FeasibilityVerdict, type PlanAssessment } from '@barbican/shared';

const DECISION_STYLE: Record<
  FeasibilityVerdict['decision'],
  { label: string; color: string; hint: string }
> = {
  viable: { label: '可行', color: 'success', hint: '所有方案都能落到具体数据上' },
  partial: { label: '部分可行', color: 'warning', hint: '有方案能落地，也有方案算不出来——缺口已逐条列出' },
  infeasible: { label: '不可行', color: 'error', hint: '没有任何方案能落到数据上，不生成代码' },
  unknown: { label: '未裁决', color: 'default', hint: '探针未执行完成，本次没有可行性结论' },
};

const SCORE_LABELS: { key: keyof FeasibilityVerdict['scores']; label: string; inverse?: boolean }[] = [
  { key: 'dataSupport', label: '数据支撑' },
  { key: 'coverage', label: '覆盖比例' },
  { key: 'actionability', label: '可行动性' },
  { key: 'complianceRisk', label: '合规风险', inverse: true },
];

const pct = (n: number): string => `${Math.round(n * 100)}%`;

function PlanRow({
  plan,
  onPublish,
  publishDisabled,
}: {
  plan: PlanAssessment;
  onPublish?: (plan: PlanAssessment) => void;
  publishDisabled?: boolean;
}) {
  const landable = plan.landableRegions > 0;
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: '1fr auto',
        gap: 6,
        padding: '8px 0',
        borderTop: '1px solid var(--border-soft)',
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>{plan.plan}</span>
          <Tag color={landable ? 'success' : 'error'} style={{ marginInlineEnd: 0 }}>
            可落地 {plan.landableRegions}/{plan.regions}
          </Tag>
          {plan.openType ? (
            <Tag color={plan.openType === '受限开放' ? 'orange' : 'blue'} style={{ marginInlineEnd: 0 }}>
              {plan.openType}
            </Tag>
          ) : null}
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
          {plan.out}
          {plan.coreResource ? ` ｜ 核心数据：${plan.coreResource}` : ''}
          {plan.updateFrequency ? `（${plan.updateFrequency}）` : ''}
        </div>
        {plan.missing.length > 0 ? (
          <div style={{ fontSize: 12, color: 'var(--color-warning-text, #ad6800)', marginTop: 2 }}>
            缺口：{plan.missing.join('、')}
          </div>
        ) : null}
        {plan.blockers.map((b, i) => (
          <div key={i} style={{ fontSize: 12, color: 'var(--color-error-text, #a8071a)', marginTop: 2 }}>
            阻断（{b.kind}）：{b.detail}
          </div>
        ))}
      </div>
      <div style={{ fontSize: 12, color: 'var(--text-secondary)', whiteSpace: 'nowrap', paddingTop: 2 }}>
        {plan.bestRegion ?? '—'}
      </div>
      {onPublish && landable ? (
        <div style={{ gridColumn: '1 / -1', paddingTop: 2 }}>
          {/* 选方案入口（B 路径）：只有被探针核实可落地的方案才给注册入口——
              注册是长期承诺，把算不出来的方案登记成函数等于对外卖一个空承诺。 */}
          <Button size="small" disabled={publishDisabled} onClick={() => onPublish(plan)}>
            注册为函数…
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function VerdictCard({
  verdict,
  onPublish,
  publishDisabled,
}: {
  verdict: FeasibilityVerdict;
  /** 选定方案后的回调（B 路径）。缺省 = 该轮不可发布（无留档 taskId），不渲染按钮。 */
  onPublish?: (plan: PlanAssessment) => void;
  publishDisabled?: boolean;
}) {
  const style = DECISION_STYLE[verdict.decision];
  const plans = verdict.plans ?? [];

  return (
    <div
      style={{
        background: 'var(--bg-card)',
        border: '1px solid var(--border-soft)',
        borderRadius: 8,
        padding: '10px 12px',
        marginBottom: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Tag color={style.color} style={{ marginInlineEnd: 0, fontWeight: 600 }}>
          可行性：{style.label}
        </Tag>
        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{style.hint}</span>
      </div>

      <div style={{ display: 'flex', gap: 16, marginTop: 8, flexWrap: 'wrap' }}>
        {SCORE_LABELS.map(({ key, label, inverse }) => {
          const value = verdict.scores[key];
          const risky = inverse === true && value >= 0.6;
          return (
            <Tooltip key={key} title={inverse ? '越高越危险，与其余三项方向相反' : '越高越好'}>
              <span style={{ fontSize: 12, color: risky ? 'var(--color-error-text, #a8071a)' : 'var(--text-secondary)' }}>
                {label} <strong>{pct(value)}</strong>
              </span>
            </Tooltip>
          );
        })}
        {verdict.coverageRatio > 0 ? (
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            综合覆盖 <strong>{pct(verdict.coverageRatio)}</strong>
          </span>
        ) : null}
      </div>

      {verdict.usageBasis === 'default' ? (
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--color-warning-text, #ad6800)' }}>
          合规风险按<strong>策略缺省口径</strong>
          {verdict.usageScope ? `（${USAGE_SCOPE_LABELS[verdict.usageScope].label}）` : ''}
          计算，本轮用途未经你指定——分数反映的是缺省假定，不代表数据本身有问题。
          这份结论的合规前提是「未指定用途」，不得直接当作对外的定论；需要按具体用途评估时，明确用途后重评。
        </div>
      ) : null}

      {verdict.declarationNotes && verdict.declarationNotes.length > 0 ? (
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--color-warning-text, #ad6800)' }}>
          <div style={{ marginBottom: 2 }}>方案集已按规则调整（评估口径随之变化）：</div>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {verdict.declarationNotes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {plans.length > 0 ? (
        <div style={{ marginTop: 6 }}>
          {plans.map((p) => (
            <PlanRow key={p.plan} plan={p} onPublish={onPublish} publishDisabled={publishDisabled} />
          ))}
        </div>
      ) : null}

      {verdict.decision === 'unknown' ? (
        <Alert
          type="info"
          showIcon
          style={{ marginTop: 8 }}
          message="本次未做可行性裁决"
          description={
            verdict.probedNote ??
            '探针未执行完成。请注意：这不等于「可行」——没有结论时不要把它当成通过。'
          }
        />
      ) : null}
    </div>
  );
}
