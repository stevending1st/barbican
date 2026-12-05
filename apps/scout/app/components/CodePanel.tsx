'use client';

/** 代码面板（FR-402）：折叠（默认收起）+ 语法高亮 + 一键复制；静态审查失败红框标注。
 *  轻量高亮：有序主正则（注释 → 字符串 → 关键字 → 数字）分词后渲染为 React 元素
 *  （零依赖、XSS 安全——不经 innerHTML）；升级路径：需要更丰富高亮时可换 prism/shiki，
 *  面板结构不变。 */
import { useState, type ReactNode } from 'react';
import { Button, Collapse, Typography } from 'antd';

const { Text } = Typography;

const TOKEN_COLORS = {
  comment: '#6a737d',
  string: '#a31515',
  keyword: '#0000ff',
  number: '#098655',
} as const;

// 有序主正则：注释 → 字符串（单/双/反引号）→ 关键字 → 数字；各分支均至少消费 1 字符，无死循环。
const TOKEN_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)|\b(import|export|from|const|let|var|await|async|function|return|default|new|if|else|while|for|of|in|true|false|null|undefined)\b|\b(\d+(?:\.\d+)?)\b/g;

function highlight(code: string): ReactNode[] {
  const re = new RegExp(TOKEN_RE.source, 'g'); // 每次调用新建实例，不共享 lastIndex 状态
  const parts: ReactNode[] = [];
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) parts.push(code.slice(last, m.index));
    const full = m[0];
    const color = m[1]
      ? TOKEN_COLORS.comment
      : m[2]
        ? TOKEN_COLORS.string
        : m[3]
          ? TOKEN_COLORS.keyword
          : TOKEN_COLORS.number;
    parts.push(
      <span key={key++} style={{ color, ...(m[1] ? { fontStyle: 'italic' as const } : {}) }}>
        {full}
      </span>,
    );
    last = m.index + full.length;
  }
  if (last < code.length) parts.push(code.slice(last));
  return parts;
}

export function CodePanel({ code, reviewFailed }: { code: string; reviewFailed?: boolean }) {
  const [copied, setCopied] = useState(false);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用（非安全上下文等）时静默忽略 */
    }
  };

  return (
    <Collapse
      style={reviewFailed ? { borderColor: '#ff4d4f' } : undefined}
      items={[
        {
          key: 'code',
          label: reviewFailed ? <Text type="danger">生成代码（已被拦截）</Text> : '生成代码',
          children: (
            <div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
                <Button size="small" onClick={() => void copy()}>
                  {copied ? '已复制' : '复制'}
                </Button>
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: 12,
                  background: '#fafafa',
                  border: '1px solid #eee',
                  borderRadius: 6,
                  overflowX: 'auto',
                  fontSize: 13,
                  lineHeight: 1.6,
                }}
              >
                <code style={{ fontFamily: 'ui-monospace, Consolas, Menlo, monospace' }}>{highlight(code)}</code>
              </pre>
            </div>
          ),
        },
      ]}
    />
  );
}
