'use client';

/** 状态面板（FR-401）：展示当前任务所处域。协议无逐域进度通道，域推进由页面侧
 *  按时间推断控制（gate 阶段时长 ≈ 签名配对等待 + 摆渡延迟，见 page 的 GATE_PHASE_MS）；
 *  手写步骤圆点而非 antd Steps（规避 items API 的版本差异）。 */
import { Card, Typography } from 'antd';
import { DOMAIN_LABELS, type DomainName } from '@barbican/shared';

const { Text } = Typography;

export type TaskPhase =
  | { state: 'idle' }
  | { state: 'submitting' } // 斥候处理中（FR-101「斥候正在探查」）
  | { state: 'gate' } // 已得 taskId，城门校验/摆渡中
  | { state: 'barbican' } // 轮询阶段，瓮城沙箱执行中
  | { state: 'done' } // 成功
  | { state: 'blocked'; domain: DomainName } // 拦截：斥候审查 / 城门校验 / 瓮城审计
  | { state: 'timeout' }; // 前端轮询超时（任务可能仍在处理）

type StepState = 'wait' | 'active' | 'done' | 'error';

interface StepDef {
  domain: DomainName;
  state: StepState;
  desc: string;
}

const DOT_COLORS: Record<StepState, string> = {
  wait: '#d9d9d9',
  active: '#1677ff',
  done: '#52c41a',
  error: '#ff4d4f',
};

const wait = (domain: DomainName, desc = ''): StepDef => ({ domain, state: 'wait', desc });
const done = (domain: DomainName, desc: string): StepDef => ({ domain, state: 'done', desc });
const active = (domain: DomainName, desc: string): StepDef => ({ domain, state: 'active', desc });
const errored = (domain: DomainName, desc: string): StepDef => ({ domain, state: 'error', desc });

function stepsFor(phase: TaskPhase): StepDef[] {
  switch (phase.state) {
    case 'idle':
      return [wait('scout', '等待提问'), wait('gate'), wait('barbican')];
    case 'submitting':
      return [active('scout', '斥候正在探查…'), wait('gate'), wait('barbican')];
    case 'gate':
      return [done('scout', '生成与审查通过'), active('gate', '校验 · 摆渡中…')];
    case 'barbican':
      return [done('scout', '生成与审查通过'), done('gate', '摆渡完成'), active('barbican', '沙箱执行中…')];
    case 'done':
      return [done('scout', '生成与审查通过'), done('gate', '摆渡完成'), done('barbican', '结果已回传')];
    case 'blocked':
      if (phase.domain === 'scout') {
        return [errored('scout', '静态审查拦截'), wait('gate'), wait('barbican')];
      }
      if (phase.domain === 'gate') {
        return [done('scout', '生成与审查通过'), errored('gate', '城门校验拦截'), wait('barbican')];
      }
      return [done('scout', '生成与审查通过'), done('gate', '摆渡完成'), errored('barbican', '沙箱执行拦截')];
    case 'timeout':
      return [done('scout', '生成与审查通过'), done('gate', '摆渡完成'), active('barbican', '仍在处理（前端已超时）')];
  }
}

export function StatusPanel({ phase }: { phase: TaskPhase }) {
  return (
    <Card title="任务状态" size="small">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {stepsFor(phase).map((s) => (
          <div key={s.domain} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <span
              style={{
                width: 12,
                height: 12,
                borderRadius: '50%',
                flexShrink: 0,
                marginTop: 4,
                background: DOT_COLORS[s.state],
                boxShadow: s.state === 'active' ? '0 0 0 3px rgba(22, 119, 255, 0.2)' : undefined,
              }}
            />
            <span>
              <Text strong={s.state !== 'wait'}>{DOMAIN_LABELS[s.domain]}</Text>
              {s.desc ? (
                <>
                  <br />
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {s.desc}
                  </Text>
                </>
              ) : null}
            </span>
          </div>
        ))}
      </div>
    </Card>
  );
}
