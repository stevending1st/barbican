'use client';

/** 算法规格卡（FR-603 编辑扩展）：让「人审与法务审」的那一层真正可改。
 *
 *  为什么规格要摆在结果旁边、还要能改：规格是这套系统里唯一人看得懂、也唯一该由人负责的一层。
 *  模型写错了口径、多写了一步、漏了一条边界，此前只能重问一遍碰运气；现在可以指出哪一句不对。
 *
 *  编辑的语义是**重新生成**，不是打补丁：改完规格点提交，会带着新规格重出代码并重过静态审查，
 *  旧的代码当场作废。所以按钮不叫「保存」而叫「按此规格重新生成」——如果它只保存文本，
 *  就等于让人审的东西和实际跑的东西分成两份，而那正是这套架构最想消灭的失败模式。
 *
 *  三个不装懂的地方：
 *   1. 强制边界声明由系统按用途补写，人删了会被补回。本组件不预判哪几条是强制的——
 *      前端复制一份规则必然与服务端漂移；改为提交后如实回显「这几条被补回了」。
 *   2. 关键词夹具模式（mock）不读规格，改了什么代码都不会变。服务端返回 specApplied=false 时
 *      必须直说，否则演示里「改了没反应」会被当成 bug 或（更糟）被当成生效了。
 *   3. 编辑过的规格仍是不可信输入，服务端会重新校验。本地不做「看起来合法就放行」的乐观判断：
 *      提交失败就留在编辑态并显示原因，不假装保存成功。 */
import { useState } from 'react';
import { Alert, Button, Input, Tag, Tooltip } from 'antd';
import type { AlgorithmSpec, SchemaField } from '@barbican/shared';

const { TextArea } = Input;

export interface SpecSubmitResult {
  ok: boolean;
  /** 失败原因（服务端收口拒绝 / 生成失败 / 审查拦截）。 */
  reason?: string;
  /** 被系统补回的强制边界声明：人删过，系统加回来了。 */
  restored?: string[];
  /** 本次生成是否真读了规格。mock 夹具恒为 false。 */
  specApplied?: boolean;
}

interface Props {
  spec: AlgorithmSpec;
  disabled?: boolean;
  onSubmit: (draft: AlgorithmSpec) => Promise<SpecSubmitResult>;
}

const rowStyle: React.CSSProperties = { display: 'flex', gap: 6, alignItems: 'flex-start', marginBottom: 6 };

/** 小结标签：只讲规模，不讲内容——内容要展开看，别让人凭数字下判断。 */
function counts(spec: AlgorithmSpec): string {
  const parts = [`${spec.steps.length} 步`];
  if (spec.rules.length) parts.push(`${spec.rules.length} 条规则`);
  if (spec.inputs.length) parts.push(`${spec.inputs.length} 个入参`);
  parts.push(`${spec.outputSchema.length} 列输出`, `${spec.caveats.length} 条边界`);
  return parts.join(' · ');
}

export function SpecCard({ spec, disabled, onSubmit }: Props) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<AlgorithmSpec | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<SpecSubmitResult | null>(null);

  const editing = draft !== null;
  const view = draft ?? spec;

  const startEdit = (): void => {
    setFeedback(null);
    setDraft({ ...spec, steps: [...spec.steps], rules: [...spec.rules], outputSchema: [...spec.outputSchema], caveats: [...spec.caveats], inputs: [...spec.inputs] });
    setOpen(true);
  };

  const cancel = (): void => {
    setDraft(null);
    setFeedback(null);
  };

  const patch = (next: Partial<AlgorithmSpec>): void => setDraft((d) => (d ? { ...d, ...next } : d));

  const submit = async (): Promise<void> => {
    if (!draft || submitting) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const result = await onSubmit(draft);
      setFeedback(result);
      if (result.ok) setDraft(null); // 成功才退出编辑态：失败留在原地，人能接着改
    } finally {
      setSubmitting(false);
    }
  };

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
        <Tag color={spec.revisedFrom ? 'purple' : 'blue'} style={{ marginInlineEnd: 0, fontWeight: 600 }}>
          算法规格
        </Tag>
        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{counts(spec)}</span>
        {spec.revisedFrom ? (
          <Tooltip title={`由上一版修订而来：${spec.revisedFrom}`}>
            <Tag style={{ marginInlineEnd: 0 }}>人改版</Tag>
          </Tooltip>
        ) : null}
        <span style={{ flex: 1 }} />
        <Button size="small" type="link" style={{ padding: 0, height: 'auto' }} onClick={() => setOpen((v) => !v)}>
          {open ? '收起' : '展开审阅'}
        </Button>
        {!editing ? (
          <Button size="small" type="link" style={{ padding: 0, height: 'auto' }} disabled={disabled} onClick={startEdit}>
            编辑
          </Button>
        ) : null}
      </div>

      {open ? (
        <div style={{ marginTop: 8, fontSize: 12 }}>
          {/* 步骤 */}
          <div style={{ fontWeight: 600, marginBottom: 4 }}>计算步骤</div>
          {view.steps.map((s, i) => (
            <div key={i} style={rowStyle}>
              <span style={{ width: 18, flexShrink: 0, color: 'var(--text-secondary)', paddingTop: 5 }}>{s.order}.</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                {editing ? (
                  <>
                    <Input
                      size="small"
                      value={s.action}
                      placeholder="这一步做什么（动词短语）"
                      onChange={(e) =>
                        patch({ steps: view.steps.map((x, j) => (j === i ? { ...x, action: e.target.value } : x)) })
                      }
                    />
                    <Input
                      size="small"
                      style={{ marginTop: 4 }}
                      value={s.target ?? ''}
                      placeholder="作用对象（表 / 资源 / 中间量，可留空）"
                      onChange={(e) =>
                        patch({ steps: view.steps.map((x, j) => (j === i ? { ...x, target: e.target.value || undefined } : x)) })
                      }
                    />
                  </>
                ) : (
                  <>
                    <div>{s.action}</div>
                    {s.target ? <div style={{ color: 'var(--text-secondary)' }}>对象：{s.target}</div> : null}
                  </>
                )}
              </div>
              {editing ? (
                <Button
                  size="small"
                  type="text"
                  danger
                  onClick={() =>
                    patch({
                      steps: view.steps
                        .filter((_, j) => j !== i)
                        .map((x, j) => ({ ...x, order: j + 1 })),
                    })
                  }
                >
                  删除
                </Button>
              ) : null}
            </div>
          ))}
          {editing ? (
            <Button
              size="small"
              type="dashed"
              block
              style={{ marginBottom: 10 }}
              onClick={() => patch({ steps: [...view.steps, { order: view.steps.length + 1, action: '', target: undefined }] })}
            >
              ＋ 添加步骤
            </Button>
          ) : null}

          {/* 判定规则 */}
          <div style={{ fontWeight: 600, marginBottom: 4, marginTop: 6 }}>判定规则</div>
          {view.rules.length === 0 && !editing ? (
            <div style={{ color: 'var(--text-secondary)', marginBottom: 8 }}>本轮规格没有判定规则（纯取数与聚合）。</div>
          ) : null}
          {view.rules.map((r, i) => (
            <div
              key={i}
              style={{
                border: '1px solid var(--border-soft)',
                borderRadius: 6,
                padding: '6px 8px',
                marginBottom: 6,
              }}
            >
              {editing ? (
                <>
                  <Input
                    size="small"
                    value={r.when}
                    placeholder="当……（条件）"
                    onChange={(e) => patch({ rules: view.rules.map((x, j) => (j === i ? { ...x, when: e.target.value } : x)) })}
                  />
                  <Input
                    size="small"
                    style={{ marginTop: 4 }}
                    value={r.then}
                    placeholder="则……（结论）"
                    onChange={(e) => patch({ rules: view.rules.map((x, j) => (j === i ? { ...x, then: e.target.value } : x)) })}
                  />
                  <Input
                    size="small"
                    style={{ marginTop: 4 }}
                    value={r.else ?? ''}
                    placeholder="否则……（可留空）"
                    onChange={(e) =>
                      patch({ rules: view.rules.map((x, j) => (j === i ? { ...x, else: e.target.value || undefined } : x)) })
                    }
                  />
                  <Input
                    size="small"
                    style={{ marginTop: 4 }}
                    value={r.basis}
                    placeholder="依据（口径 / 阈值来源）——没有依据的规则不要写"
                    onChange={(e) => patch({ rules: view.rules.map((x, j) => (j === i ? { ...x, basis: e.target.value } : x)) })}
                  />
                  <div style={{ textAlign: 'right', marginTop: 2 }}>
                    <Button size="small" type="text" danger onClick={() => patch({ rules: view.rules.filter((_, j) => j !== i) })}>
                      删除这条规则
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <div>
                    当 {r.when} → {r.then}
                    {r.else ? `；否则 ${r.else}` : ''}
                  </div>
                  <div style={{ color: 'var(--text-secondary)' }}>依据：{r.basis}</div>
                </>
              )}
            </div>
          ))}
          {editing ? (
            <Button
              size="small"
              type="dashed"
              block
              style={{ marginBottom: 10 }}
              onClick={() => patch({ rules: [...view.rules, { when: '', then: '', basis: '' }] })}
            >
              ＋ 添加规则
            </Button>
          ) : null}

          {/* 输出列 */}
          <div style={{ fontWeight: 600, marginBottom: 4, marginTop: 6 }}>
            输出列
            <span style={{ fontWeight: 400, color: 'var(--text-secondary)', marginLeft: 6 }}>
              （执行期会按这份清单逐列比对，多一列少一列都不出网）
            </span>
          </div>
          {view.outputSchema.map((f, i) => (
            <div key={i} style={rowStyle}>
              <div style={{ flex: 1, minWidth: 0, display: 'flex', gap: 4 }}>
                {editing ? (
                  <>
                    <Input
                      size="small"
                      style={{ width: 120 }}
                      value={f.name}
                      placeholder="列名"
                      onChange={(e) =>
                        patch({ outputSchema: view.outputSchema.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })
                      }
                    />
                    <Input
                      size="small"
                      style={{ width: 80 }}
                      value={f.type}
                      placeholder="类型"
                      onChange={(e) =>
                        patch({ outputSchema: view.outputSchema.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)) })
                      }
                    />
                    <Input
                      size="small"
                      value={f.description}
                      placeholder="这一列的含义"
                      onChange={(e) =>
                        patch({
                          outputSchema: view.outputSchema.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)),
                        })
                      }
                    />
                  </>
                ) : (
                  <div>
                    <strong>{f.name}</strong>
                    <span style={{ color: 'var(--text-secondary)' }}>（{f.type}）{f.description}</span>
                  </div>
                )}
              </div>
              {editing ? (
                <Button
                  size="small"
                  type="text"
                  danger
                  onClick={() => patch({ outputSchema: view.outputSchema.filter((_, j) => j !== i) })}
                >
                  删除
                </Button>
              ) : null}
            </div>
          ))}
          {editing ? (
            <Button
              size="small"
              type="dashed"
              block
              style={{ marginBottom: 10 }}
              onClick={() =>
                patch({ outputSchema: [...view.outputSchema, { name: '', type: 'string', description: '' } as SchemaField] })
              }
            >
              ＋ 添加输出列
            </Button>
          ) : null}

          {/* 边界声明 */}
          <div style={{ fontWeight: 600, marginBottom: 4, marginTop: 6 }}>边界声明</div>
          {editing ? (
            <>
              <TextArea
                value={view.caveats.join('\n')}
                autoSize={{ minRows: 3, maxRows: 8 }}
                placeholder="每行一条：这个结论不能用来做什么"
                onChange={(e) =>
                  patch({
                    caveats: e.target.value
                      .split('\n')
                      .map((x) => x.trim())
                      .filter((x) => x !== ''),
                  })
                }
              />
              <div style={{ color: 'var(--text-secondary)', marginTop: 4 }}>
                与用途相关的边界声明由系统强制保留，删掉会被自动补回并如实告知——那几句是责任边界，不是内容。
              </div>
            </>
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {view.caveats.map((c) => (
                <li key={c} style={{ marginBottom: 2 }}>
                  {c}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {editing ? (
        <>
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 10 }}
            message="改规格会按新规格重新生成代码并重过静态审查"
            description="不是给现有代码打补丁：人审的规格与机器跑的代码必须是同一件事，否则这次修改只是多了一份没人执行的文本。"
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 8, justifyContent: 'flex-end' }}>
            <Button size="small" onClick={cancel} disabled={submitting}>
              取消
            </Button>
            <Button size="small" type="primary" loading={submitting} onClick={() => void submit()}>
              按此规格重新生成
            </Button>
          </div>
        </>
      ) : null}

      {feedback && !feedback.ok ? (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 8 }}
          message="这一版规格没有通过"
          description={feedback.reason ?? '未知原因'}
        />
      ) : null}

      {feedback && feedback.ok && feedback.specApplied === false ? (
        <Alert
          type="info"
          showIcon
          style={{ marginTop: 8 }}
          message="当前是关键词夹具模式，规格未参与代码生成"
          description="夹具按问题匹配固定代码，不读规格——所以本次代码与改规格前相同。接入真实模型后，规格才会真正决定生成什么。这条信息必须说：不然「改了没反应」会被误读成生效了。"
        />
      ) : null}

      {feedback && feedback.ok && feedback.restored && feedback.restored.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 8 }}
          message={`系统补回了 ${feedback.restored.length} 条强制边界声明`}
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {feedback.restored.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          }
        />
      ) : null}
    </div>
  );
}
