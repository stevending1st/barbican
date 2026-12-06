'use client';

/** 澄清卡（FR-601 的界面落点）：「用对话框确认需求」只剩一种情形。
 *
 *  粒度、结论形态、目标都是系统按原话推断的，不再占用选择题；用途按部署方策略取缺省。
 *  所以这张卡当前**只在策略为 `ask`（不设缺省用途）时出现**，且只问一栏：用途。
 *  这不是「澄清流程缩水」，是把流程留给真正推不出来的那一件事——用途决定合规边界与
 *  责任归属，只有人知道；而「你要按地区还是按个人分析」，系统比用户更清楚该怎么判。
 *
 *  三条不变的取舍：
 *  1. 每个问题都带 why。不给理由的反问会被随手点掉，等于没有确认。
 *  2. 顶部回显「系统目前理解成什么」，含缺省值的来源。用户看不见这句，就发现不了偏差。
 *  3. 卡上不出现任何硬编码的缺省用途：文案全部来自后端下发的 policy。
 *     否则配置把口径改成「常规」，界面仍写「最严」——配置生效了，人看到的却是另一套。
 */
import { useState } from 'react';
import { Alert, Button, Radio, Typography } from 'antd';
import {
  SUBJECT_KIND_LABELS,
  USAGE_SCOPE_LABELS,
  type ClarifyAnswer,
  type ClarifyQuestion,
  type IntentDraft,
  type UsageScope,
} from '@barbican/shared';

const { Text } = Typography;

/** 后端下发的生效策略。界面只消费，不再自行推断缺省值。 */
export interface ClarifyPolicy {
  id: string;
  label: string;
  defaultUsage: UsageScope | null;
  /** 配置非法时的提示：静默回落等于配置失效而无人知。 */
  warning?: string;
}

export interface ClarifyCardProps {
  draft: IntentDraft;
  questions: ClarifyQuestion[];
  policy: ClarifyPolicy;
  /** 上一轮已答内容（多轮澄清时保留选择，不让用户重填）。 */
  initial?: ClarifyAnswer[];
  disabled?: boolean;
  onSubmit: (answers: ClarifyAnswer[]) => void;
}

/** 草稿 → 一句人话。这一栏的目的不是复述需求，而是让人看见**系统替你定了什么**。 */
function summarizeDraft(draft: IntentDraft, policy: ClarifyPolicy): string {
  const parts: string[] = [];
  if (draft.subjectKind) parts.push(`对象 ${SUBJECT_KIND_LABELS[draft.subjectKind].label}（按原话推断）`);
  if (draft.identityFactors.length) parts.push(`标识 ${draft.identityFactors.join('/')}`);
  if (draft.objective) parts.push(`目标「${draft.objective}」`);
  if (parts.length === 0) return '（尚未形成任何理解）';
  // 缺省用途恒定显示，且标明来源——这一项不上问答，但必须在人眼前，
  // 否则缺省值就成了看不见的黑箱，风险全落在一个没人读过的字段上。
  if (policy.defaultUsage) {
    parts.push(`用途 ${USAGE_SCOPE_LABELS[policy.defaultUsage].label}（按策略缺省，非本人指定）`);
  }
  return parts.join(' ｜ ');
}

export function ClarifyCard({ draft, questions, policy, initial, disabled, onSubmit }: ClarifyCardProps): React.ReactElement {
  const [single, setSingle] = useState<Record<string, string>>(() => {
    const seed: Record<string, string> = {};
    for (const q of questions) {
      const v = initial?.find((a) => a.field === q.field)?.values[0];
      if (v) seed[q.field] = v;
    }
    return seed;
  });

  const valueOf = (field: string): string[] => (single[field] ? [single[field]] : []);
  const ready = questions.every((q) => valueOf(q.field).length > 0);

  const submit = (): void => {
    const answers: ClarifyAnswer[] = questions
      .map((q) => ({ field: q.field, values: valueOf(q.field) }))
      .filter((a) => a.values.length > 0);
    if (answers.length === 0) return;
    onSubmit(answers);
  };

  return (
    <div>
      <div style={{ marginBottom: 8 }}>
        <Text strong>需要先确认一件事</Text>
      </div>
      {policy.warning && (
        <Alert type="warning" showIcon banner style={{ marginBottom: 10 }} message={policy.warning} />
      )}
      <div
        style={{
          fontSize: 12,
          color: 'var(--text-secondary, #8c8c8c)',
          background: 'var(--bg-input-zone, #fafafa)',
          border: '1px solid var(--border-soft, #f0f0f0)',
          borderRadius: 6,
          padding: '6px 8px',
          marginBottom: 10,
        }}
      >
        系统目前的理解：{summarizeDraft(draft, policy)}
      </div>
      {questions.map((q, i) => (
        <div key={q.field} style={{ marginBottom: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 2 }}>
            {i + 1}. {q.ask}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary, #8c8c8c)', marginBottom: 6 }}>{q.why}</div>
          <Radio.Group
            value={single[q.field]}
            onChange={(e) => setSingle((prev) => ({ ...prev, [q.field]: e.target.value as string }))}
            disabled={disabled}
            style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
          >
            {(q.options ?? []).map((o) => (
              <Radio key={o.value} value={o.value}>
                <span style={{ fontSize: 13 }}>{o.label}</span>
                {o.hint && <Text type="secondary" style={{ fontSize: 12, marginLeft: 6 }}>{o.hint}</Text>}
              </Radio>
            ))}
          </Radio.Group>
        </div>
      ))}
      <Button type="primary" size="small" disabled={!ready || disabled} onClick={submit}>
        确认并继续
      </Button>
      {!ready && (
        <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
          选定后即可继续
        </Text>
      )}
      <div style={{ fontSize: 12, color: 'var(--text-secondary, #8c8c8c)', marginTop: 10 }}>
        {policy.defaultUsage
          ? `结论形态与判断对象都由系统按原话推定，用途按「${USAGE_SCOPE_LABELS[policy.defaultUsage].label}」评估——都不占用你的选择题。缺省口径会写进本轮记录，事后可查。`
          : '判断对象与结论形态由系统按原话推定；用途需由你指定（当前策略不设缺省）。它决定本轮的合规前提，因此不替你决定。'}
      </div>
    </div>
  );
}
