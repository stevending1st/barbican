'use client';

/** 气泡内的只读代码块（折叠）：一次性分析代码的家——中间栏只留给函数，
 *  提问轮生成/被拦截的代码在这里看。只读、不可编辑、不提供重跑入口：
 *  调试是函数的事，一次性脚本想换做法，改规格重新生成（SpecCard）才是正道。 */
import { Collapse, Typography } from 'antd';

const { Text } = Typography;
const MONO = 'ui-monospace, Consolas, Menlo, monospace';

export function CodePeek({ code, label }: { code: string; label?: string }) {
  return (
    <Collapse
      size="small"
      ghost
      items={[
        {
          key: 'code',
          label: <Text type="secondary" style={{ fontSize: 12 }}>{label ?? '查看本轮代码'}</Text>,
          children: (
            <pre
              style={{
                margin: 0,
                padding: 8,
                maxHeight: 260,
                overflow: 'auto',
                background: 'var(--editor-bg)',
                borderRadius: 6,
                fontSize: 12,
                lineHeight: '18px',
                fontFamily: MONO,
                whiteSpace: 'pre',
                color: 'var(--editor-fg)',
              }}
            >
              <code>{code}</code>
            </pre>
          ),
        },
      ]}
      style={{ margin: '4px 0' }}
    />
  );
}
