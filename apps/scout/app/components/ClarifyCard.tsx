'use client';

/** 澄清卡（FR-601 的界面落点）：「用对话框确认需求」到底长什么样。
 *
 *  三条设计取舍：
 *  1. 每个问题都带 why。不给理由的反问会被随手点掉，等于没有确认。
 *  2. **只问只有用户知道的事**：对象粒度、要回答什么。结论形态是技术判断（系统推定）；
 *     用途取决于部署方策略——设了缺省就不问但必须显示，没设缺省就必须问。
 *  3. 顶部回显「系统目前理解成什么」，含缺省值的来源。用户看不见这句话，
 *     就没法发现理解偏差；缺省值不标来源，就会被误认成系统认定他要出证。
 *
 *  卡上不出现任何硬编码的缺省用途：文案全部来自后端下发的 policy。
 *  否则配置把口径改成「常规」，界面仍写「最严」——配置生效了，人看到的却是另一套。
 */
import { useState } from 'react';
import { Alert, Button, Checkbox, Input, Radio, Typography } from 'antd';
import {
  OUTPUT_FORM_LABELS,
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

/** 草稿 → 一句人话。空字段不显示，避免「对象：未定」这种噪音。 */
function summarizeDraft(draft: IntentDraft, policy: ClarifyPolicy): string {
  const parts: string[] = [];
  if (draft.subjectKind) parts.push(`对象 ${SUBJECT_KIND_LABELS[draft.subjectKind].label}`);
  if (draft.identityFactors.length) parts.push(`标识 ${draft.identityFactors.join('/')}`);
  if (draft.outputForm) parts.push(`结论 ${OUTPUT_FORM_LABELS[draft.outputForm].label}（系统推定）`);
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
  const initialValue = (field: string): string[] =>
    initial?.find((a) => a.field === field)?.values ?? [];

  const [single, setSingle] = useState<Record<string, string>>(() => {
    const seed: Record<string, string> = {};
    for (const q of questions) {
      if (q.field === 'identityFactors') continue;
      const v = initialValue(q.field)[0];
      if (v) seed[q.field] = v;
    }
    return seed;
  });
  const [multi, setMulti] = useState<Record<string, string[]>>(() => ({ identityFactors: initialValue('identityFactors') }));
  const [objective, setObjective] = useState<string>(() => initialValue('objective')[0] ?? draft.objective ?? '');

  const valueOf = (field: string): string[] =>
    field === 'objective' ? (objective.trim() ? [objective.trim()] : []) : field === 'identityFactors' ? (multi[field] ?? []) : single[field] ? [single[field]] : [];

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
        <Text strong>需要先确认几件事</Text>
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
          {q.field === 'objective' ? (
            <Input.TextArea
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              autoSize={{ minRows: 1, maxRows: 3 }}
              maxLength={200}
              disabled={disabled}
              placeholder="例如：判断某地区进出口规模在各省中的位置"
            />
          ) : q.field === 'identityFactors' ? (
            <Checkbox.Group
              value={multi.identityFactors ?? []}
              onChange={(v) => setMulti((prev) => ({ ...prev, identityFactors: v as string[] }))}
              disabled={disabled}
              style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
              options={(q.options ?? []).map((o) => ({
                value: o.value,
                label: (
                  <span style={{ fontSize: 13 }}>
                    {o.label}
                    {o.hint && <Text type="secondary" style={{ fontSize: 12, marginLeft: 6 }}>{o.hint}</Text>}
                  </span>
                ),
              }))}
            />
          ) : (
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
          )}
        </div>
      ))}
      <Button type="primary" size="small" disabled={!ready || disabled} onClick={submit}>
        确认并继续
      </Button>
      {!ready && (
        <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
          答完全部问题后即可继续
        </Text>
      )}
      <div style={{ fontSize: 12, color: 'var(--text-secondary, #8c8c8c)', marginTop: 10 }}>
        {policy.defaultUsage
          ? `结论形态由系统按目标推定，用途按「${USAGE_SCOPE_LABELS[policy.defaultUsage].label}」评估——两项都不占用你的选择题。缺省口径会写进本轮记录，事后可查；需要改时再改，改动本身留痕。`
          : '结论形态由系统按目标推定；用途需由你指定（当前策略不设缺省）。缺省口径写进记录后即成为本轮的合规前提，因此不替你决定。'}
      </div>
    </div>
  );
}
