'use client';

/** 中间栏：函数显示与调试面板（B 路径）。这个面板只留给函数——
 *  一次性分析代码不在这里（进气泡只读查看），这里显示的是已注册/待注册的函数制品，
 *  并提供两个调试动作：改代码 → 发布新版本；填入参 → 试调用。
 *
 *  编辑器风格（亮/暗两套 --editor-* 变量，见 globals.css）：行号 + 轻量语法高亮 + 一键复制。
 *  可编辑实现：textarea 叠加在高亮层之上（文字透明、光标可见），两层共用同一套字体/行高/内边距，
 *  滚动时高亮层按 textarea 的 scrollTop/scrollLeft 反向平移，因此编辑过程中始终保有语法高亮，
 *  且不依赖任何编辑器依赖（保持零依赖与 XSS 安全：不经 innerHTML）。
 *  五态：empty（还没有函数）/ pending（注册或调用进行中）/ success（函数已投递）/
 *  blocked（审查拦截·红色原因条）/ error（发布或修订失败）。 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Button, Input, Modal, Spin, Tag, Tooltip, Typography } from 'antd';
import type { ParamSpec } from '@barbican/shared';

const { Text } = Typography;

/** 面板数据源（page.tsx 写入；CodePanel 只负责渲染与就地编辑）。 */
export interface CodePanelFnContext {
  /** 函数名：标签显示 `${name}.ts`，调试调用走 /api/fn/{name}。 */
  name: string;
  /** 注册表分配的版本（回执到达后回填）。 */
  version?: string;
  /** 函数入参契约（manifest.inputs）：渲染试调用表单。 */
  inputs?: ParamSpec[];
}

export interface CodePanelView {
  state: 'empty' | 'pending' | 'success' | 'blocked' | 'error';
  code?: string;
  reason?: string;
  taskId?: string;
  /** 函数上下文：有它才按「函数面板」渲染；没有时面板只会是空态或过渡态。 */
  fn?: CodePanelFnContext;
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
  const fn = view.fn;
  switch (view.state) {
    case 'pending':
      return (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Spin size="small" />
          <Text style={{ color: 'var(--editor-fg)', fontSize: 12 }}>{dirty ? '注册新版本中…' : '注册函数中…'}</Text>
        </span>
      );
    case 'success':
      return (
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          {fn?.version ? <Tag color="success" style={{ margin: 0 }}>v{fn.version}</Tag> : null}
          <Text style={{ color: 'var(--editor-success-fg)', fontSize: 12 }}>
            {dirty ? '已修改 · 可发新版本' : fn?.version ? '审查通过 · 已注册' : '审查通过 · 注册中'}
          </Text>
          {view.taskId ? (
            <Text style={{ color: '#6e7681', fontSize: 12, fontFamily: MONO }}>{view.taskId.slice(0, 8)}</Text>
          ) : null}
        </span>
      );
    case 'blocked':
      return <Text style={{ color: 'var(--editor-error-fg)', fontSize: 12 }}>静态审查拦截</Text>;
    case 'error':
      return <Text style={{ color: 'var(--editor-error-fg)', fontSize: 12 }}>发布失败</Text>;
    default:
      return <Text style={{ color: '#6e7681', fontSize: 12 }}>还没有函数</Text>;
  }
}

/** 试调用表单：按 manifest.inputs 渲染。数值/布尔尽量按声明转型，转不动就按字符串交给
 *  服务端校验——契约拒绝由瓮城回执说清楚，前端不重复实现一套校验。 */
function TryCallModal({
  fn,
  open,
  submitting,
  onSubmit,
  onClose,
}: {
  fn: CodePanelFnContext;
  open: boolean;
  submitting: boolean;
  onSubmit: (params: Record<string, unknown>) => void;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const inputs = fn.inputs ?? [];
  useEffect(() => {
    if (open) setValues({}); // 每次打开都是一次新的试调用，不带上次残留
  }, [open]);

  const buildParams = (): Record<string, unknown> => {
    const params: Record<string, unknown> = {};
    for (const p of inputs) {
      const raw = (values[p.name] ?? '').trim();
      if (raw === '') continue; // 缺省交给服务端按 required 判断
      if (p.type === 'number') {
        const n = Number(raw);
        params[p.name] = Number.isFinite(n) ? n : raw;
      } else if (p.type === 'boolean') {
        params[p.name] = raw === 'true' ? true : raw === 'false' ? false : raw;
      } else {
        params[p.name] = raw;
      }
    }
    return params;
  };

  return (
    <Modal
      title={`试调用 ${fn.name}`}
      open={open}
      onCancel={onClose}
      okText="调用"
      cancelText="取消"
      confirmLoading={submitting}
      onOk={() => onSubmit(buildParams())}
      destroyOnHidden
    >
      {inputs.length === 0 ? (
        <Text type="secondary">该函数没有声明入参，直接调用即可。</Text>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {inputs.map((p) => (
            <div key={p.name}>
              <div style={{ marginBottom: 4, fontSize: 12 }}>
                <Text strong style={{ fontFamily: MONO }}>
                  {p.name}
                </Text>
                <Tag style={{ marginLeft: 6, fontSize: 11 }}>{p.type}</Tag>
                {p.required ? (
                  <Text type="danger" style={{ fontSize: 11 }}>
                    必填
                  </Text>
                ) : (
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    可选
                  </Text>
                )}
              </div>
              <Input
                value={values[p.name] ?? ''}
                onChange={(e) => setValues((prev) => ({ ...prev, [p.name]: e.target.value }))}
                placeholder={p.description}
                maxLength={p.maxLength ?? 200}
              />
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

export function CodePanel({
  view,
  onRepublish,
  republishing = false,
  onTryCall,
  calling = false,
}: {
  view: CodePanelView;
  /** 人改了函数代码后点「发布新版本」时回调；没有函数上下文时不显示。 */
  onRepublish?: (code: string) => void;
  republishing?: boolean;
  /** 人点「试调用」并填完入参时回调；调用结果进气泡（沿用 /api/result 轮询），不回面板。 */
  onTryCall?: (params: Record<string, unknown>) => void;
  calling?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [draft, setDraft] = useState(view.code ?? '');
  const [tryOpen, setTryOpen] = useState(false);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);

  // 外部（新版本注册/拦截）写入新代码时同步草稿；仅在内容确实变化时覆盖，避免打断正在进行的编辑输入。
  useEffect(() => {
    if (view.code !== undefined && view.code !== draft) setDraft(view.code);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在 view.code 变化时同步
  }, [view.code]);

  const code = draft;
  const hasCode = code.length > 0;
  const lines = code.split('\n');
  const dirty = view.code !== undefined && code !== view.code;
  const fn = view.fn;
  const canRepublish = Boolean(fn && onRepublish) && hasCode && !republishing && !calling;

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

  const republish = (): void => {
    if (!onRepublish || !fn || !canRepublish) return;
    onRepublish(code);
  };

  const tryCall = (params: Record<string, unknown>): void => {
    if (!onTryCall || !fn) return;
    setTryOpen(false);
    onTryCall(params);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, background: 'var(--editor-bg)' }}>
      {/* 头部栏：函数名标签 + 版本徽标 + 调试动作（发布新版本 / 试调用 / 复制） */}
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
          <Text style={{ color: 'var(--editor-fg)', fontSize: 13, fontWeight: 600, fontFamily: MONO }}>
            {fn ? `${fn.name}.ts` : '函数面板'}
          </Text>
          {stateBadge(view, dirty)}
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {fn && hasCode && onRepublish ? (
            <Tooltip title="提交修改后的函数代码：静态审查 → 签名 → 注册新版本（版本号由注册表递增，契约不变）">
              <Button
                type={dirty ? 'primary' : 'text'}
                size="small"
                loading={republishing}
                disabled={!canRepublish}
                style={{ fontSize: 12, ...(dirty ? {} : { color: 'var(--editor-fg)' }) }}
                onClick={republish}
              >
                发布新版本
              </Button>
            </Tooltip>
          ) : null}
          {fn && onTryCall && view.state === 'success' ? (
            <Button
              type="text"
              size="small"
              loading={calling}
              style={{ color: 'var(--editor-fg)', fontSize: 12, flexShrink: 0 }}
              onClick={() => setTryOpen(true)}
            >
              试调用
            </Button>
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

      {/* 正文：五态分支（pending 且已有代码时保留编辑器——注册期间用户可以继续改） */}
      {view.state === 'pending' && !hasCode ? (
        <div style={CENTER_STYLE}>
          <Spin />
          <Text style={{ color: 'var(--editor-fg)', fontSize: 13 }}>正在生成函数制品…</Text>
        </div>
      ) : view.state === 'error' ? (
        <div style={CENTER_STYLE}>
          <Text style={{ color: 'var(--editor-error-fg)', fontSize: 13, maxWidth: '80%', wordBreak: 'break-word' }}>{view.reason}</Text>
        </div>
      ) : !hasCode ? (
        <div style={CENTER_STYLE}>
          <Text style={{ color: '#8b8b8b', fontSize: 13, lineHeight: 1.8 }}>
            在裁决卡选择方案注册函数后，函数代码将显示在这里
            <br />
            可直接修改并发新版本，或填入参试调用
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
            // 静态审查失败时以红色边框标注代码区（原因条在头部下方）。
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
                // Ctrl/Cmd + Enter 直接发新版本，符合编辑器习惯；不干扰普通回车换行。
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  republish();
                }
              }}
              spellCheck={false}
              aria-label="函数代码，可直接编辑并发新版本"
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

      {/* 底部提示条：仅函数可编辑时常驻，说明两个调试动作 */}
      {hasCode && fn && onRepublish ? (
        <div
          style={{
            flexShrink: 0,
            padding: '4px 12px',
            borderTop: '1px solid var(--border-soft)',
            background: 'var(--editor-header-bg)',
          }}
        >
          <Text style={{ color: '#6e7681', fontSize: 11 }}>
            可直接编辑函数代码 · Ctrl/⌘+Enter 或点「发布新版本」提交（契约不变，版本由注册表递增）
          </Text>
        </div>
      ) : null}

      {fn && onTryCall ? (
        <TryCallModal fn={fn} open={tryOpen} submitting={calling} onSubmit={tryCall} onClose={() => setTryOpen(false)} />
      ) : null}
    </div>
  );
}
