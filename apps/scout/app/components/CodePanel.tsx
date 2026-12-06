'use client';

/** 中间代码编辑器面板（FR-402）：跟随配色的编辑器风格（亮/暗两套 --editor-* 变量，见 globals.css）——行号 + 轻量语法高亮 + 一键复制。
 *  五态：empty（尚未生成）/ pending（生成中）/ success（审查通过·已签名投递）/
 *  blocked（静态审查拦截·红色原因条）/ error（生成或提交失败）。
 *  轻量高亮：有序主正则（注释 → 字符串 → 关键字 → 数字）分词后渲染为 React 元素
 *  （零依赖、XSS 安全——不经 innerHTML）；升级路径：需要更丰富高亮时可换 prism/shiki，面板结构不变。
 *  行号对齐约定：gutter 与代码区共用 lineHeight（20px）与顶部 padding（8px）；代码区 white-space: pre 不折行，
 *  gutter 以 sticky left 固定，横向滚动时行号保持可见。 */
import { useState, type CSSProperties, type ReactNode } from 'react';
import { Button, Spin, Typography } from 'antd';

const { Text } = Typography;

/** 中间栏数据源（page.tsx 每轮提交写入；CodePanel 只负责渲染）。 */
export interface CodePanelView {
  state: 'empty' | 'pending' | 'success' | 'blocked' | 'error';
  code?: string;
  reason?: string;
  taskId?: string;
}

const MONO = 'ui-monospace, Consolas, Menlo, monospace';
const LINE_HEIGHT = 20;

const TOKEN_COLORS = {
  comment: 'var(--editor-token-comment)',
  string: 'var(--editor-token-string)',
  keyword: 'var(--editor-token-keyword)',
  number: 'var(--editor-token-number)',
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

/** pending / error / empty 三种正文占位的公共样式（深色面板居中）。 */
const CENTER_STYLE: CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 10,
  background: 'var(--editor-bg)',
  padding: 16,
  textAlign: 'center',
};

/** 头部状态徽标：按 state 给文案（深色底对比色）。 */
function stateBadge(view: CodePanelView): ReactNode {
  switch (view.state) {
    case 'pending':
      return (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Spin size="small" />
          <Text style={{ color: 'var(--editor-fg)', fontSize: 12 }}>斥候生成中…</Text>
        </span>
      );
    case 'success':
      return (
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <Text style={{ color: 'var(--editor-success-fg)', fontSize: 12 }}>审查通过 · 已签名投递</Text>
          {view.taskId ? (
            <Text style={{ color: '#6e7681', fontSize: 12, fontFamily: MONO }}>{view.taskId.slice(0, 8)}</Text>
          ) : null}
        </span>
      );
    case 'blocked':
      return <Text style={{ color: 'var(--editor-error-fg)', fontSize: 12 }}>静态审查拦截</Text>;
    case 'error':
      return <Text style={{ color: 'var(--editor-error-fg)', fontSize: 12 }}>生成失败</Text>;
    default:
      return <Text style={{ color: '#6e7681', fontSize: 12 }}>尚未生成</Text>;
  }
}

export function CodePanel({ view }: { view: CodePanelView }) {
  const [copied, setCopied] = useState(false);
  const code = view.code ?? ''; // 空串 = 无可展示代码（blocked 缺 code 的兜底）
  const hasCode = code.length > 0;
  const lines = code.split('\n');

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
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, background: 'var(--editor-bg)' }}>
      {/* 头部栏：文件名 + 状态徽标 + 复制 */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          padding: '8px 12px',
          background: 'var(--editor-header-bg)',
          borderBottom: '1px solid var(--border-soft)',
          flexShrink: 0,
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <Text style={{ color: 'var(--editor-fg)', fontSize: 13, fontWeight: 600, fontFamily: MONO }}>generated.ts</Text>
          {stateBadge(view)}
        </span>
        {hasCode ? (
          <Button
            type="text"
            size="small"
            style={{ color: 'var(--editor-fg)', fontSize: 12, flexShrink: 0 }}
            onClick={() => void copy()}
          >
            {copied ? '已复制' : '复制'}
          </Button>
        ) : null}
      </div>

      {/* 拦截原因条（红色，仅 blocked 且有原因时） */}
      {view.state === 'blocked' && view.reason ? (
        <div style={{ padding: '6px 12px', background: 'rgba(255, 77, 79, 0.12)', color: 'var(--editor-error-fg)', fontSize: 12, flexShrink: 0 }}>
          拦截原因：{view.reason}
        </div>
      ) : null}

      {/* 正文：五态分支 */}
      {view.state === 'pending' ? (
        <div style={CENTER_STYLE}>
          <Spin />
          <Text style={{ color: 'var(--editor-fg)', fontSize: 13 }}>斥候正在生成并审查…</Text>
        </div>
      ) : view.state === 'error' ? (
        <div style={CENTER_STYLE}>
          <Text style={{ color: 'var(--editor-error-fg)', fontSize: 13, maxWidth: '80%', wordBreak: 'break-word' }}>{view.reason}</Text>
        </div>
      ) : !hasCode ? (
        <div style={CENTER_STYLE}>
          <Text style={{ color: '#8b8b8b', fontSize: 13, lineHeight: 1.8 }}>
            在右侧发起提问，生成的代码将实时展示在这里
            <br />
            审查拦截时会以红色原因条标注
          </Text>
        </div>
      ) : (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: 'flex',
            overflow: 'auto',
            background: 'var(--editor-bg)',
            // FR-402：静态审查失败时以红色边框标注代码区（原因条在头部下方）。
            ...(view.state === 'blocked'
              ? { border: '1px solid var(--editor-error-fg)', boxSizing: 'border-box' as const }
              : {}),
          }}
        >
          <div
            style={{
              position: 'sticky',
              left: 0,
              flexShrink: 0,
              padding: '8px 0',
              background: 'var(--editor-bg)',
              borderRight: '1px solid var(--border-soft)',
              userSelect: 'none',
            }}
          >
            {lines.map((_, i) => (
              <div
                key={i}
                style={{
                  height: LINE_HEIGHT,
                  lineHeight: `${LINE_HEIGHT}px`,
                  padding: '0 10px',
                  fontSize: 12,
                  color: '#6e7681',
                  fontFamily: MONO,
                  textAlign: 'right',
                }}
              >
                {i + 1}
              </div>
            ))}
          </div>
          <pre
            style={{
              margin: 0,
              padding: '8px 12px',
              fontSize: 13,
              lineHeight: `${LINE_HEIGHT}px`,
              whiteSpace: 'pre',
              color: 'var(--editor-fg)',
              fontFamily: MONO,
            }}
          >
            <code>{highlight(code)}</code>
          </pre>
        </div>
      )}
    </div>
  );
}
