'use client';

/** 主界面（FR-101/401~404）：三栏布局——左：站点标题 + 模型设置入口 + 域状态面板（FR-401）；
 *  中：代码编辑器面板（最新生成/被拦截代码，FR-402）；右：对话流 + 输入区（FR-101）。
 *  提交后 POST /api/ask 同步返回 taskId + code，随后以 500ms 间隔轮询 GET /api/result/{taskId}
 *  （≤15s，限额均取自 shared LIMITS）；状态面板的域推进按时间推断（协议无逐域进度
 *  通道，gate 阶段时长 ≈ 签名配对等待 + 摆渡延迟，见 GATE_PHASE_MS）。 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, Input, Typography } from 'antd';
import Link from 'next/link';
import { loadLlmOverride } from '@/lib/llm-config';
import { DOMAIN_LABELS, LIMITS, type TaskOutcome } from '@barbican/shared';
import type { PipelineResult } from '@/lib/pipeline'; // type-only：不进客户端 bundle
import { StatusPanel, type TaskPhase } from './components/StatusPanel';
import { CodePanel, type CodePanelView } from './components/CodePanel';
import { ResultView } from './components/ResultView';

const { TextArea } = Input;
const { Title, Text } = Typography;

interface ChatItem {
  key: number;
  role: 'user' | 'system';
  text?: string;
  error?: boolean;
  reviewFailed?: boolean;
  reviewReason?: string;
  outcome?: TaskOutcome;
  timedOut?: boolean;
}

/** gate 阶段时长估计：签名配对等待（≤500ms）+ 摆渡延迟（800ms）+ 余量。 */
const GATE_PHASE_MS = LIMITS.ferryDelayMs + 600;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export default function Home() {
  const [items, setItems] = useState<ChatItem[]>([]);
  const [phase, setPhase] = useState<TaskPhase>({ state: 'idle' });
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const cancelRef = useRef(0); // 轮询取消令牌：每提交新任务自增，旧轮询自动终止
  const keyRef = useRef(1);
  const [uiConfigured, setUiConfigured] = useState(false); // 设置页是否已存 UI 配置；挂载后读取，避免 hydration 不一致
  const [codeView, setCodeView] = useState<CodePanelView>({ state: 'empty' }); // 中间代码编辑器数据源

  useEffect(() => {
    setUiConfigured(loadLlmOverride() !== null);
  }, []);

  const pushItem = (item: Omit<ChatItem, 'key'>): number => {
    const key = keyRef.current++;
    setItems((prev) => [...prev, { ...item, key }]);
    return key;
  };

  const patchItem = (key: number, patch: Partial<ChatItem>): void => {
    setItems((prev) => prev.map((it) => (it.key === key ? { ...it, ...patch } : it)));
  };

  const pollLoop = async (taskId: string, itemKey: number): Promise<void> => {
    const myCancel = cancelRef.current;
    const t0 = Date.now();
    while (Date.now() - t0 < LIMITS.pollMaxWaitMs) {
      await sleep(LIMITS.pollIntervalMs);
      if (myCancel !== cancelRef.current) return; // 已被新任务取代
      try {
        const res = await fetch(`/api/result/${taskId}`);
        if (myCancel !== cancelRef.current) return;
        if (!res.ok) continue; // 瞬时异常，继续轮询至截止
        const data = (await res.json()) as { found: boolean; outcome?: TaskOutcome };
        if (data.found && data.outcome) {
          patchItem(itemKey, { outcome: data.outcome });
          // 拦截域由 outcome 携带（斥候审查在请求阶段返回；城门/瓮城在此回传），不再硬编码为瓮城。
          setPhase(data.outcome.ok
            ? { state: 'done' }
            : { state: 'blocked', domain: data.outcome.domain ?? 'barbican' });
          return;
        }
      } catch {
        /* 网络瞬时异常，继续轮询 */
      }
      if (Date.now() - t0 >= GATE_PHASE_MS) {
        setPhase((prev) => (prev.state === 'gate' ? { state: 'barbican' } : prev));
      }
    }
    if (myCancel !== cancelRef.current) return;
    patchItem(itemKey, {
      timedOut: true,
      text: `分析超时（${LIMITS.pollMaxWaitMs / 1000}s）——任务可能仍在处理，请查看城门/瓮城终端日志。`,
    });
    setPhase({ state: 'timeout' });
  };

  const submit = async (): Promise<void> => {
    const question = input.trim();
    if (!question || busy) return;
    cancelRef.current += 1; // 取消进行中的轮询
    setBusy(true);
    setInput('');
    setCodeView({ state: 'pending' }); // 中间栏先进入生成态
    pushItem({ role: 'user', text: question });
    const sysKey = pushItem({ role: 'system', text: `${DOMAIN_LABELS.scout}正在探查…` });
    setPhase({ state: 'submitting' });
    try {
      const res = await fetch('/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // llm = UI 运行时 override（事件时读取 localStorage，无 hydration 问题；未配置时省略字段）。
        body: JSON.stringify({ question, llm: loadLlmOverride() ?? undefined }),
      });
      const data = (await res.json()) as PipelineResult;
      if (data.ok) {
        setCodeView({ state: 'success', code: data.code, taskId: data.taskId });
        patchItem(sysKey, { text: undefined }); // 撤下占位文案，等待轮询结果
        setPhase({ state: 'gate' });
        void pollLoop(data.taskId, sysKey);
        return;
      }
      if (data.stage === 'ast') {
        // FR-404 拦截事件：气泡只留 Alert 文案，代码 + 原因进中间栏（FR-402）
        setCodeView({ state: 'blocked', code: data.code, reason: data.reason });
        patchItem(sysKey, { text: undefined, reviewFailed: true, reviewReason: data.reason });
        setPhase({ state: 'blocked', domain: 'scout' });
      } else {
        setCodeView({ state: 'error', reason: `生成失败（${data.stage}）：${data.reason}` });
        patchItem(sysKey, { text: `生成失败（${data.stage}）：${data.reason}`, error: true });
        setPhase({ state: 'blocked', domain: 'scout' });
      }
    } catch (err) {
      const reason = `提交失败：${err instanceof Error ? err.message : String(err)}`;
      setCodeView({ state: 'error', reason });
      patchItem(sysKey, { text: reason, error: true });
      setPhase({ state: 'blocked', domain: 'scout' });
    } finally {
      setBusy(false);
    }
  };

  const renderSystem = (it: ChatItem): ReactNode => {
    if (it.outcome) return <ResultView outcome={it.outcome} />;
    if (it.reviewFailed) {
      // 代码展示已移至中间栏，气泡只保留拦截文案（FR-404）
      return (
        <Alert
          type="error"
          showIcon
          message="瓮城拦截"
          description={`拦截域：${DOMAIN_LABELS.scout}审查 —— ${it.reviewReason ?? ''}（代码见中间栏）`}
        />
      );
    }
    if (it.timedOut) return <Text type="warning">{it.text}</Text>;
    if (!it.text) return <Text type="secondary">摆渡与沙箱执行中…</Text>;
    return <Text type={it.error ? 'danger' : undefined}>{it.text}</Text>;
  };

  return (
    <div
      style={{
        display: 'flex',
        gap: 16,
        padding: 16,
        height: '100vh',
        boxSizing: 'border-box',
        background: 'var(--bg-page)',
      }}
    >
      {/* 左：站点标题 + 模型设置入口 + 域状态（FR-401） */}
      <div style={{ width: 280, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ background: 'var(--bg-card)', borderRadius: 8, border: '1px solid var(--border-soft)', padding: '12px 16px' }}>
          <Title level={5} style={{ margin: 0 }}>
            瓮城 Barbican
          </Title>
          <Text type="secondary" style={{ fontSize: 12 }}>
            让 AI 的代码进得来，让企业的数据出不去
          </Text>
          <div
            style={{
              marginTop: 10,
              paddingTop: 8,
              borderTop: '1px solid var(--border-soft)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <Link href="/settings">
              <Button type="text" size="small" style={{ padding: '0 4px', fontSize: 12, height: 'auto' }}>
                模型设置
              </Button>
            </Link>
            <Text type={uiConfigured ? 'success' : 'secondary'} style={{ fontSize: 12 }}>
              {uiConfigured ? 'UI 配置生效中' : '跟随服务端默认'}
            </Text>
          </div>
        </div>
        <StatusPanel phase={phase} />
      </div>
      {/* 中：代码编辑器面板（FR-402，深色编辑器风格：行号 + 高亮 + 复制） */}
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--editor-bg)', // 中栏编辑器底：跟随配色方案（亮/暗）
          borderRadius: 8,
          border: '1px solid var(--border-soft)',
          overflow: 'hidden',
        }}
      >
        <CodePanel view={codeView} />
      </div>
      {/* 右：对话流 + 输入区（FR-101） */}
      <div
        style={{
          width: 440,
          flexShrink: 0,
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--bg-card)',
          borderRadius: 8,
          border: '1px solid var(--border-soft)',
          overflow: 'hidden',
        }}
      >
        <div style={{ flex: 1, overflowY: 'auto', padding: 16, minHeight: 0 }}>
          {items.length === 0 && (
            <Text type="secondary">试着问：统计各城市用户数量分布</Text>
          )}
          {items.map((it) => (
            <div
              key={it.key}
              style={{
                display: 'flex',
                justifyContent: it.role === 'user' ? 'flex-end' : 'flex-start',
                marginBottom: 12,
              }}
            >
              <div
                style={{
                  maxWidth: it.role === 'user' ? '85%' : '100%',
                  padding: '10px 14px',
                  borderRadius: 10,
                  background: it.role === 'user' ? '#1677ff' : 'var(--bg-card)', // 用户气泡蓝两方案保留
                  border: it.role === 'user' ? undefined : '1px solid var(--border-soft)',
                  boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
                  color: it.role === 'user' ? '#fff' : undefined,
                }}
              >
                {it.role === 'user' ? it.text : renderSystem(it)}
              </div>
            </div>
          ))}
        </div>
        {/* 底：输入区（FR-101 Enter 提交）；TextArea maxLength 与服务端问题长度上限一致
            （pipeline.ts MAX_QUESTION_LENGTH——该模块含服务端依赖，客户端不可导入） */}
        <div style={{ padding: 16, borderTop: '1px solid var(--border-soft)', background: 'var(--bg-input-zone)' }}>
          <TextArea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder="描述你的数据分析问题（Enter 发送，Shift+Enter 换行）"
            autoSize={{ minRows: 2, maxRows: 5 }}
            maxLength={2000}
            disabled={busy}
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              Enter 发送 · Shift+Enter 换行
            </Text>
            <Button type="primary" loading={busy} disabled={!input.trim()} onClick={() => void submit()}>
              发送
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
