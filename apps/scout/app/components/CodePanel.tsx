'use client';

/** 中间代码编辑器面板（FR-402）：跟随配色的编辑器风格（亮/暗两套 --editor-* 变量，见 globals.css）——
 *  行号 + 轻量语法高亮 + 一键复制 + **可编辑并重跑**。
 *  五态：empty（尚未生成）/ pending（生成中）/ success（审查通过·已签名投递）/
 *  blocked（静态审查拦截·红色原因条）/ error（生成或提交失败）。
 *
 *  可编辑实现：textarea 叠加在高亮层之上（文字透明、光标可见），两层共用同一套字体/行高/内边距，
 *  滚动时高亮层按 textarea 的 scrollTop/scrollLeft 反向平移，因此编辑过程中始终保有语法高亮，
 *  且不依赖任何编辑器依赖（保持零依赖与 XSS 安全：不经 innerHTML）。
 *  修改后点击「运行」→ 交由父级走 /api/run（审查 + 签名 + 轮询），与自动生成共用同一套状态机。 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Button, Spin, Tooltip, Typography } from 'antd';

const { Text } = Typography;

/** 中间栏数据源（page.tsx 每轮提交写入；CodePanel 只负责渲染与就地编辑）。 */
export interface CodePanelView {
  state: 'empty' | 'pending' | 'success' | 'blocked' | 'error';
  code?: string;
  reason?: string;
  taskId?: string;
}

const MONO = 'ui-monospace, Consolas, Menlo, monospace';
const LINE_HEIGHT = 20;
const CODE_FONT_SIZE = 13;
const CODE_PADDING = '8px 12px';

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
function stateBadge(view: CodePanelView, dirty: boolean): ReactNode {
  switch (view.state) {
    case 'pending':
      return (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Spin size="small" />
          <Text style={{ color: 'var(--editor-fg)', fontSize: 12 }}>沙箱执行中…</Text>
        </span>
      );
    case 'success':
      return (
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <Text style={{ color: 'var(--editor-success-fg)', fontSize: 12 }}>
            {dirty ? '已修改 · 待运行' : '审查通过 · 已签名投递'}
          </Text>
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

export function CodePanel({
  view,
  onRun,
  running = false,
}: {
  view: CodePanelView;
  /** 用户编辑后点击「运行」时回调；未提供则不显示运行按钮（如只读场景）。 */
  onRun?: (code: string) => void;
  running?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [draft, setDraft] = useState(view.code ?? '');
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);

  // 外部（新一轮生成/拦截）写入新代码时同步草稿；仅在内容确实变化时覆盖，避免打断正在进行的编辑输入。
  useEffect(() => {
    if (view.code !== undefined && view.code !== draft) setDraft(view.code);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在 view.code 变化时同步
  }, [view.code]);

  const code = draft;
  const hasCode = code.length > 0;
  const lines = code.split('\n');
  const dirty = view.code !== undefined && code !== view.code;
  const canRun = Boolean(onRun) && hasCode && !running;

  // 高亮层跟随 textarea 滚动（两层内容几何一致，只需反向平移）。
  const syncScroll = (): void => {
    const ta = taRef.current;
    const pre = preRef.current;
    if (!ta || !pre) return;
    pre.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
    const gutter = ta.parentElement?.previousElementSibling as HTMLElement | null;
    if (gutter) {
      const inner = gutter.firstElementChild as HTMLElement | null;
      if (inner) inner.style.transform = `translateY(${-ta.scrollTop}px)`;
    }
  };

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用（非安全上下文等）时静默忽略 */
    }
  };

  const run = (): void => {
    if (!onRun || !canRun) return;
    onRun(code);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, background: 'var(--editor-bg)' }}>
      {/* 头部栏：文件名 + 状态徽标 + 运行 / 复制 */}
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
          {stateBadge(view, dirty)}
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {hasCode && onRun ? (
            <Tooltip title="提交修改后的代码：静态审查 → 签名 → 摆渡 → 沙箱执行">
              <Button
                type={dirty ? 'primary' : 'text'}
                size="small"
                loading={running}
                disabled={!canRun}
                style={{ fontSize: 12, ...(dirty ? {} : { color: 'var(--editor-fg)' }) }}
                onClick={run}
              >
                运行
              </Button>
            </Tooltip>
          ) : null}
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
        </span>
      </div>

      {/* 拦截原因条（红色，仅 blocked 且有原因时） */}
      {view.state === 'blocked' && view.reason ? (
        <div style={{ padding: '6px 12px', background: 'rgba(255, 77, 79, 0.12)', color: 'var(--editor-error-fg)', fontSize: 12, flexShrink: 0 }}>
          拦截原因：{view.reason}
        </div>
      ) : null}

      {/* 正文：五态分支（pending 且已有代码时保留编辑器——重跑过程中用户可以继续改） */}
      {view.state === 'pending' && !hasCode ? (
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
            overflow: 'hidden',
            background: 'var(--editor-bg)',
            // FR-402：静态审查失败时以红色边框标注代码区（原因条在头部下方）。
            ...(view.state === 'blocked'
              ? { border: '1px solid var(--editor-error-fg)', boxSizing: 'border-box' as const }
              : {}),
          }}
        >
          {/* 行号槽：内部随 textarea 滚动反向平移 */}
          <div
            style={{
              flexShrink: 0,
              padding: '8px 0',
              background: 'var(--editor-bg)',
              borderRight: '1px solid var(--border-soft)',
              userSelect: 'none',
              overflow: 'hidden',
            }}
          >
            <div>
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
          </div>

          {/* 代码区：高亮层（背景）+ 透明 textarea（前景，负责编辑与滚动） */}
          <div style={{ position: 'relative', flex: 1, minWidth: 0, overflow: 'hidden' }}>
            <pre
              ref={preRef}
              aria-hidden
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                margin: 0,
                padding: CODE_PADDING,
                width: 'max-content',
                minWidth: '100%',
                fontSize: CODE_FONT_SIZE,
                lineHeight: `${LINE_HEIGHT}px`,
                whiteSpace: 'pre',
                color: 'var(--editor-fg)',
                fontFamily: MONO,
                pointerEvents: 'none',
              }}
            >
              <code>{highlight(code)}</code>
            </pre>
            <textarea
              ref={taRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onScroll={syncScroll}
              onKeyDown={(e) => {
                // Ctrl/Cmd + Enter 直接运行，符合编辑器习惯；不干扰普通回车换行。
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  run();
                }
              }}
              spellCheck={false}
              aria-label="生成的查询代码，可直接编辑"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                height: '100%',
                margin: 0,
                padding: CODE_PADDING,
                border: 'none',
                outline: 'none',
                resize: 'none',
                background: 'transparent',
                color: 'transparent',
                caretColor: 'var(--editor-fg)',
                fontSize: CODE_FONT_SIZE,
                lineHeight: `${LINE_HEIGHT}px`,
                fontFamily: MONO,
                whiteSpace: 'pre',
                overflow: 'auto',
                tabSize: 2,
              }}
            />
          </div>
        </div>
      )}

      {/* 底部提示条：仅在可编辑且尚未提示过运行方式时常驻，避免占用过多高度 */}
      {hasCode && onRun ? (
        <div
          style={{
            flexShrink: 0,
            padding: '4px 12px',
            borderTop: '1px solid var(--border-soft)',
            background: 'var(--editor-header-bg)',
          }}
        >
          <Text style={{ color: '#6e7681', fontSize: 11 }}>
            可直接编辑此代码 · Ctrl/⌘+Enter 或点「运行」提交修改
          </Text>
        </div>
      ) : null}
    </div>
  );
}
