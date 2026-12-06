'use client';

/** 主界面（FR-101/401~404）：三栏布局——左：站点标题 + 模型设置入口 + 域状态面板（FR-401）；
 *  中：代码编辑器面板（最新生成/被拦截代码，FR-402）；右：对话流 + 输入区（FR-101）。
 *  提交后 POST /api/ask 同步返回 taskId + code，随后以 500ms 间隔轮询 GET /api/result/{taskId}
 *  （≤15s，限额均取自 shared LIMITS）；状态面板的域推进按时间推断（协议无逐域进度
 *  通道，gate 阶段时长 ≈ 签名配对等待 + 摆渡延迟，见 GATE_PHASE_MS）。 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, Drawer, Empty, Input, Modal, Spin, Tag, Typography } from 'antd';
import Link from 'next/link';
import { loadLlmOverride } from '@/lib/llm-config';
import {
  DOMAIN_LABELS,
  LIMITS,
  type AlgorithmSpec,
  type ClarifyAnswer,
  type ClarifyQuestion,
  type FeasibilityVerdict,
  type IntentDraft,
  type TaskOutcome,
} from '@barbican/shared';
import type { PipelineResult } from '@/lib/pipeline'; // type-only：不进客户端 bundle
import { StatusPanel, type TaskPhase } from './components/StatusPanel';
import { CodePanel, type CodePanelView } from './components/CodePanel';
import { ResultView } from './components/ResultView';
import { ClarifyCard, type ClarifyPolicy } from './components/ClarifyCard';
import { VerdictCard } from './components/VerdictCard';
import { SpecCard, type SpecSubmitResult } from './components/SpecCard';

const { TextArea } = Input;
const { Title, Text } = Typography;

/** 会话（服务端 data/sessions.db）：一次「新建对话」= 一条会话，会话内有若干轮问答。
 *  列表只带统计（轮次/状态/时间），详情才有每轮代码与结果。
 *  前端本地定义形状，不复用 lib/session-store（该模块依赖原生数据库驱动，不能进客户端包）。 */
/** pending=已投递未回填；done=执行完成；failed=执行被拦；blocked=判定不可行，未投递。 */
type RecordStatus = 'pending' | 'done' | 'failed' | 'blocked';

interface ConversationSummary {
  id: string;
  title: string;
  turnCount: number;
  failedCount: number;
  pendingCount: number;
  lastStatus: RecordStatus | null;
  updatedAt: string;
}

interface ConversationTurn {
  taskId: string;
  question: string;
  codeSource: 'llm' | 'mock' | 'edited';
  status: RecordStatus;
  rowCount: number | null;
  errorDomain: string | null;
  errorCode: string | null;
  createdAt: string;
  durationMs: number | null;
  code: string;
  outcome: TaskOutcome | null;
  /** 该轮生效的算法规格（回放时既用它还原边界声明，也用它渲染规格卡）。 */
  spec?: AlgorithmSpec | null;
  /** 该轮的可行性裁决（段2）。老记录与未做裁决的轮次为空。 */
  verdict?: FeasibilityVerdict | null;
  /** 状态 blocked 时的理由原文。 */
  reason?: string | null;
}

interface ConversationDetail {
  id: string;
  title: string;
  createdAt: string;
  records: ConversationTurn[];
}

const STATUS_LABELS: Record<RecordStatus, { text: string; color: string }> = {
  done: { text: '已完成', color: 'success' },
  failed: { text: '被拦截', color: 'error' },
  blocked: { text: '判为不可行', color: 'warning' },
  pending: { text: '未完成', color: 'default' },
};

/** ISO → 本地 MM-DD HH:mm，历史列表里按时间扫读更顺。 */
function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface ChatItem {
  key: number;
  role: 'user' | 'system';
  text?: string;
  error?: boolean;
  reviewFailed?: boolean;
  reviewReason?: string;
  outcome?: TaskOutcome;
  timedOut?: boolean;
  /** FR-601：待澄清问题。有它时渲染问答卡——这是流程的一段，不是错误。 */
  clarify?: { draft: IntentDraft; questions: ClarifyQuestion[]; policy: ClarifyPolicy };
  /** 命中 §1.4 能力边界：继续提问解决不了。 */
  compliance?: { reason: string; rule: string };
  /** FR-603：随结果返回的边界声明。 */
  caveats?: string[];
  /** FR-603 编辑扩展：这一轮生效的算法规格。有它才渲染规格卡（可看可改）。
   *  规格编辑重跑后这里换成新版，旧版留在会话库里，不被静默覆盖。 */
  spec?: AlgorithmSpec;
  /** 规格卡调 /api/respec 时用来定位「改哪一轮」——它只作查询键，新任务标识由服务端发。 */
  specTaskId?: string;
  /** FR-602：段 2 的可行性裁决（探针核实过才为 viable/partial）。 */
  verdict?: FeasibilityVerdict;
  /** 裁决为不可行：本轮不生成代码，只有裁决与理由。 */
  infeasible?: { reason: string };
  /** 该轮对应的原始问题（澄清卡提交时要用，此时输入框已被清空）。 */
  question?: string;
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
  const [running, setRunning] = useState(false); // 编辑后重跑中（与 busy 分开：不阻塞右侧输入）
  const [historyOpen, setHistoryOpen] = useState(false); // 会话抽屉（左侧「历史对话」入口）
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  // 当前会话：null 表示「还没落地的新对话」——只有首次提问成功后才在库里建会话，避免留空会话。
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [conversationTitle, setConversationTitle] = useState<string | null>(null);
  // 澄清回答累计（FR-601）：只存人点过的答案，且随「新建对话 / 换问题」清空。
  const [pendingAnswers, setPendingAnswers] = useState<ClarifyAnswer[]>([]);
  // 发布（B 路径）：人在裁决卡上选了一个可落地方案，弹窗收函数名，POST /api/publish 后
  // 沿用 /api/result 轮询等注册回执（outcome.registered）。
  const [publishTarget, setPublishTarget] = useState<{ itemKey: number; taskId: string; plan: string } | null>(null);
  const [fnName, setFnName] = useState('');
  const [publishing, setPublishing] = useState(false);

  useEffect(() => {
    setUiConfigured(loadLlmOverride() !== null);
  }, []);

  /** 拉取会话列表（打开抽屉时刷新一次，确保刚跑完的轮次在内）。 */
  const openHistory = async (): Promise<void> => {
    setHistoryOpen(true);
    setHistoryLoading(true);
    try {
      const res = await fetch('/api/conversations?limit=50');
      const data = (await res.json()) as { ok: boolean; conversations?: ConversationSummary[] };
      setConversations(data.conversations ?? []);
    } catch {
      setConversations([]);
    } finally {
      setHistoryLoading(false);
    }
  };

  /** 新建对话：清空右侧对话流、中间栏代码与状态面板，并断开当前会话归属。
   *  不写库——会话在首次提问成功时才创建，所以连点几次也不会留下空记录。 */
  const newConversation = (): void => {
    cancelRef.current += 1; // 中断进行中的轮询，避免旧任务结果落进新对话
    setBusy(false);
    setRunning(false);
    setItems([]);
    setInput('');
    setCodeView({ state: 'empty' });
    setPhase({ state: 'idle' });
    setConversationId(null);
    setConversationTitle(null);
    setPendingAnswers([]);
    setHistoryOpen(false);
  };

  /** 打开某条会话：按时间正序把每轮问答铺回对话流，代码栏停在最后一轮，可继续编辑重跑。 */
  const loadConversation = async (id: string): Promise<void> => {
    try {
      const res = await fetch(`/api/conversations/${id}`);
      const data = (await res.json()) as { ok: boolean; conversation?: ConversationDetail };
      if (!data.ok || !data.conversation) return;
      const conv = data.conversation;
      cancelRef.current += 1; // 中断进行中的轮询，避免旧任务结果覆盖回放内容
      setBusy(false);
      setRunning(false);
      setInput('');
      const next: ChatItem[] = [];
      for (const r of conv.records) {
        next.push({ key: keyRef.current++, role: 'user', text: r.question });
        // 判为不可行的轮次没有投递、没有结果可等——显示裁决与当时给的理由，
        // 而不是「该轮未取到执行结果」。两者在库里是不同状态，界面上不能糊成一句。
        const blocked = r.status === 'blocked';
        next.push({
          key: keyRef.current++,
          role: 'system',
          outcome: r.outcome ?? undefined,
          caveats: r.spec?.caveats ?? [],
          // 规格卡回放：老记录没有 spec（FR-603 之前写入的），此时不渲染卡片，而不是补一份猜的。
          spec: r.spec ?? undefined,
          specTaskId: r.spec ? r.taskId : undefined,
          verdict: r.verdict ?? undefined,
          infeasible: blocked ? { reason: r.reason ?? '已判定不可行' } : undefined,
          text: blocked ? undefined : r.outcome ? undefined : '（该轮未取到执行结果，可能已超时）',
          timedOut: !blocked && !r.outcome,
        });
      }
      setItems(next);
      setConversationId(conv.id);
      setConversationTitle(conv.title);
      setPendingAnswers([]); // 回放是只读的：不带入任何未提交的澄清答案
      const last = conv.records[conv.records.length - 1];
      // 判为不可行的轮次没有代码：中间栏保持空态，否则会挂着一个空编辑器加一个查不到的 taskId。
      setCodeView(
        last && last.status !== 'blocked'
          ? { state: 'success', code: last.code, taskId: last.taskId }
          : { state: 'empty' },
      );
      setPhase(
        !last
          ? { state: 'idle' }
          : last.status === 'blocked'
            ? { state: 'blocked', domain: 'scout' }
            : !last.outcome
              ? { state: 'timeout' }
              : last.outcome.ok
                ? { state: 'done' }
                : { state: 'blocked', domain: last.outcome.domain ?? 'barbican' },
      );
      setHistoryOpen(false);
    } catch {
      /* 网络异常：保持抽屉打开，用户可重试 */
    }
  };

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
        const data = (await res.json()) as { found: boolean; outcome?: TaskOutcome; caveats?: string[] };
        if (data.found && data.outcome) {
          // caveats 与结果同路返回（FR-603）：边界声明不能等到用户去翻历史才有。
          patchItem(itemKey, { outcome: data.outcome, caveats: data.caveats ?? [] });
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

  /** 澄清回答按字段合并：多轮澄清时后答的覆盖先答的，不让用户重填。 */
  const mergeAnswers = (prev: ClarifyAnswer[], next: ClarifyAnswer[]): ClarifyAnswer[] => {
    const map = new Map<string, ClarifyAnswer>();
    for (const a of [...prev, ...next]) map.set(a.field, a);
    return [...map.values()];
  };

  /** 统一提问通道：首次提问与「澄清后继续」共用。
   *  reuseKey 非空时复用那条系统气泡（不再追加一轮问答），让澄清卡原地变成进度提示。 */
  const askServer = async (question: string, answers?: ClarifyAnswer[], reuseKey?: number): Promise<void> => {
    cancelRef.current += 1; // 取消进行中的轮询
    setBusy(true);
    setCodeView({ state: 'pending' }); // 中间栏先进入生成态
    const sysKey = reuseKey ?? pushItem({ role: 'system', text: `${DOMAIN_LABELS.scout}正在探查…` });
    setPhase({ state: 'submitting' });
    try {
      const res = await fetch('/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // llm = UI 运行时 override（事件时读取 localStorage，无 hydration 问题；未配置时省略字段）。
        // conversationId = 当前会话；未落地的新对话不带该字段，由服务端建会话后回传 id。
        // clarify = 人在澄清卡上的回答（累计，不含模型推断的用途）。
        body: JSON.stringify({
          question,
          llm: loadLlmOverride() ?? undefined,
          conversationId: conversationId ?? undefined,
          clarify: answers?.length ? answers : undefined,
        }),
      });
      const data = (await res.json()) as PipelineResult & { conversationId?: string };
      if (data.ok) {
        if (data.conversationId) {
          setConversationId(data.conversationId);
          setConversationTitle((prev) => prev ?? question);
        }
        setCodeView({ state: 'success', code: data.code, taskId: data.taskId });
        // 裁决与代码同路进气泡：人先看「能不能做」，再看「算出来什么」。
        patchItem(sysKey, { text: undefined, verdict: data.verdict, spec: data.spec, specTaskId: data.taskId }); // 撤下占位文案，等待轮询结果
        setPhase({ state: 'gate' });
        void pollLoop(data.taskId, sysKey);
        return;
      }
      if (data.stage === 'feasibility') {
        // 段 2 判定不可行：不生成代码（这是 PRD 的硬要求，不是优化）。
        // 中间栏保持空态——没有代码可看，也不该让人以为「生成失败了」。
        setCodeView({ state: 'empty' });
        patchItem(sysKey, { text: undefined, verdict: data.verdict, infeasible: { reason: data.reason } });
        setPhase({ state: 'blocked', domain: 'scout' });
        return;
      }
      if (data.stage === 'clarify') {
        // 未澄清不是失败：中间栏回到空态（还没生成任何代码），气泡换成问答卡。
        setCodeView({ state: 'empty' });
        setPhase({ state: 'idle' });
        patchItem(sysKey, { text: undefined, clarify: data.clarify, question });
        return;
      }
      if (data.stage === 'compliance') {
        setCodeView({ state: 'empty' });
        patchItem(sysKey, { text: undefined, compliance: { reason: data.reason, rule: data.rule }, question });
        setPhase({ state: 'blocked', domain: 'scout' });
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

  const submit = async (): Promise<void> => {
    const question = input.trim();
    if (!question || busy) return;
    setInput('');
    pushItem({ role: 'user', text: question });
    setPendingAnswers([]); // 新问题：不带上一轮的澄清答案，避免需求串味
    await askServer(question);
  };

  /** 澄清卡提交：卡片原地变成进度提示，答案与前面几轮合并后重发同一问题。 */
  const answerClarify = async (key: number, question: string, answers: ClarifyAnswer[]): Promise<void> => {
    if (busy) return;
    const merged = mergeAnswers(pendingAnswers, answers);
    setPendingAnswers(merged);
    patchItem(key, { clarify: undefined, text: '已确认需求，开始生成…' });
    await askServer(question, merged, key);
  };

  /** 运行用户编辑后的代码（FR-402 编辑扩展）：与 submit 共用签名投递与轮询，区别是不经 LLM 生成。
   *  审查拦截时保留用户改动（data.code），不把编辑器内容回退掉。 */
  const runEdited = async (code: string): Promise<void> => {
    if (running) return;
    cancelRef.current += 1;
    setRunning(true);
    setCodeView({ state: 'pending', code }); // 保留代码：重跑期间仍可继续编辑
    const sysKey = pushItem({ role: 'system', text: '' });
    setPhase({ state: 'submitting' });
    // 带上本轮问题，历史记录才能追溯"这次改动是为哪个问题做的"
    const lastQuestion = [...items].reverse().find((it) => it.role === 'user')?.text ?? '';
    try {
      const res = await fetch('/api/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, question: lastQuestion, conversationId: conversationId ?? undefined }),
      });
      const data = (await res.json()) as PipelineResult & { conversationId?: string };
      if (data.ok) {
        if (data.conversationId) setConversationId(data.conversationId);
        setCodeView({ state: 'success', code: data.code, taskId: data.taskId });
        patchItem(sysKey, { text: undefined });
        setPhase({ state: 'gate' });
        void pollLoop(data.taskId, sysKey);
        return;
      }
      if (data.stage === 'ast') {
        setCodeView({ state: 'blocked', code: data.code ?? code, reason: data.reason });
        patchItem(sysKey, { text: undefined, reviewFailed: true, reviewReason: data.reason });
        setPhase({ state: 'blocked', domain: 'scout' });
        return;
      }
      setCodeView({ state: 'error', reason: `运行失败（${data.stage}）：${data.reason}` });
      patchItem(sysKey, { text: `运行失败（${data.stage}）：${data.reason}`, error: true });
      setPhase({ state: 'blocked', domain: 'scout' });
    } catch (err) {
      const reason = `运行失败：${err instanceof Error ? err.message : String(err)}`;
      setCodeView({ state: 'error', reason });
      patchItem(sysKey, { text: reason, error: true });
      setPhase({ state: 'blocked', domain: 'scout' });
    } finally {
      setRunning(false);
    }
  };

  /** 按人改后的规格重新生成（FR-603 编辑扩展）。与另外两个入口的边界：
   *  - 与 runEdited 的区别：代码仍由模型生成，只是输入换成一份人改过的规格；
   *  - 与 submit 的区别：不重走意图与裁决，那两层没变，重问一遍只会让人重答已答过的话。
   *  结果原地回到那张规格卡所在的对话气泡：人是在这张卡上改的，回执也该落回同一处。 */
  const respec = async (itemKey: number, taskId: string, draft: AlgorithmSpec): Promise<SpecSubmitResult> => {
    if (running || busy) return { ok: false, reason: '上一次投递还在进行，请稍后再试' };
    const beforePhase = phase;
    const beforeCodeView = codeView;
    cancelRef.current += 1;
    setRunning(true);
    setCodeView({ state: 'pending' });
    setPhase({ state: 'submitting' });
    patchItem(itemKey, { outcome: undefined, reviewFailed: false, reviewReason: undefined });
    try {
      const res = await fetch('/api/respec', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ taskId, spec: draft, llm: loadLlmOverride() ?? undefined }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        stage?: string;
        reason?: string;
        code?: string;
        taskId?: string;
        spec?: AlgorithmSpec;
        restored?: string[];
        specApplied?: boolean;
        conversationId?: string;
      };
      if (data.ok && data.taskId && data.code) {
        if (data.conversationId) setConversationId(data.conversationId);
        setCodeView({ state: 'success', code: data.code, taskId: data.taskId });
        patchItem(itemKey, { spec: data.spec, specTaskId: data.taskId, text: undefined });
        setPhase({ state: 'gate' });
        void pollLoop(data.taskId, itemKey);
        return { ok: true, restored: data.restored, specApplied: data.specApplied };
      }
      if (data.stage === 'ast') {
        // 拦截时保留被拒代码：中间栏要高亮标出问题行，且原气泡仍留着规格卡供继续修改。
        setCodeView({ state: 'blocked', code: data.code, reason: data.reason });
        patchItem(itemKey, { reviewFailed: true, reviewReason: data.reason });
        setPhase({ state: 'blocked', domain: 'scout' });
        return { ok: false, reason: data.reason };
      }
      // 规格本身被收口拒绝时**什么都没发生**：没有生成、没有投递。此时把中间栏与状态面板
      // 恢复到进入前的样子——原代码还在那儿（人可能还要看），也不留 submitting 的假进度。
      setPhase(beforePhase);
      setCodeView(beforeCodeView);
      return { ok: false, reason: data.reason ?? '规格未通过校验' };
    } catch (err) {
      const reason = `重新生成失败：${err instanceof Error ? err.message : String(err)}`;
      setCodeView({ state: 'error', reason });
      setPhase({ state: 'blocked', domain: 'scout' });
      return { ok: false, reason };
    } finally {
      setRunning(false);
    }
  };

  /** 打开发布弹窗（B 路径）：记录从哪张裁决卡的哪一轮、选了哪个方案。 */
  const openPublish = (itemKey: number, taskId: string, plan: string): void => {
    setFnName('');
    setPublishTarget({ itemKey, taskId, plan });
  };

  /** 确认发布：为选定方案生成函数制品并注册进瓮城。
   *  与 ask/respec 的区别：成功回执是「已登记」（outcome.registered），不是数据行——
   *  注册轮次照常进气泡与轮询，ResultView 会把 registered 字段渲染成函数回执。 */
  const confirmPublish = async (): Promise<void> => {
    const target = publishTarget;
    const name = fnName.trim();
    if (!target || !name || publishing) return;
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(name)) {
      patchItem(target.itemKey, { text: '函数名须为 2-64 位小写字母、数字或连字符', error: true });
      return;
    }
    setPublishing(true);
    const sysKey = pushItem({ role: 'system', text: `正在按方案生成函数 ${name} 并注册…` });
    setCodeView({ state: 'pending' });
    setPhase({ state: 'submitting' });
    try {
      const res = await fetch('/api/publish', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ taskId: target.taskId, plan: target.plan, fnName: name, llm: loadLlmOverride() ?? undefined }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        stage?: string;
        reason?: string;
        code?: string;
        taskId?: string;
        spec?: AlgorithmSpec;
      };
      if (data.ok && data.taskId && data.spec) {
        setPublishTarget(null);
        setCodeView({ state: 'success', code: data.code ?? '', taskId: data.taskId });
        patchItem(sysKey, { text: undefined, spec: data.spec, specTaskId: data.taskId });
        setPhase({ state: 'gate' });
        void pollLoop(data.taskId, sysKey);
        return;
      }
      setPublishTarget(null);
      setCodeView(data.code ? { state: 'blocked', code: data.code, reason: data.reason ?? '' } : { state: 'error', reason: `发布失败：${data.reason ?? ''}` });
      patchItem(sysKey, { text: `发布失败（${data.stage ?? 'request'}）：${data.reason ?? ''}`, error: true });
      setPhase({ state: 'blocked', domain: 'scout' });
    } catch (err) {
      setPublishTarget(null);
      const reason = `发布失败：${err instanceof Error ? err.message : String(err)}`;
      setCodeView({ state: 'error', reason });
      patchItem(sysKey, { text: reason, error: true });
      setPhase({ state: 'blocked', domain: 'scout' });
    } finally {
      setPublishing(false);
    }
  };

  const renderSystem = (it: ChatItem): ReactNode => {
    // 澄清卡优先于一切：此时既没有结果也没有错误，只有「还没问清」。
    if (it.clarify) {
      return (
        <ClarifyCard
          draft={it.clarify.draft}
          questions={it.clarify.questions}
          policy={it.clarify.policy}
          initial={pendingAnswers}
          disabled={busy}
          onSubmit={(answers) => void answerClarify(it.key, it.question ?? '', answers)}
        />
      );
    }
    if (it.compliance) {
      return (
        <div>
          <Alert
            type="warning"
            showIcon
            message={`不做这件事：${it.compliance.rule}`}
            description={it.compliance.reason}
            style={{ marginBottom: 8 }}
          />
          {/* 缺省用途由部署方策略决定（可能是对外出证，可能是内部决策）。个人对象撞上 §1.4
              硬拒时，必须留一条明确的放宽路径，否则「缺省从严」等于「个人对象永久不做」。
              但放宽只能由人点：这次点击会作为 usage 来源（human）进记录，系统不自己改。 */}
          <Button
            size="small"
            disabled={busy}
            onClick={() =>
              void answerClarify(it.key, it.question ?? '', [{ field: 'usage', values: ['internal-decision'] }])
            }
          >
            实际仅内部参考，按内部决策重评
          </Button>
        </div>
      );
    }
    if (it.infeasible) {
      // 不可行不是错误：数据就够了结论，继续生成只是浪费一次执行。
      return (
        <div>
          <Alert
            type="warning"
            showIcon
            message="先不做这件事：数据支撑不起该结论"
            description={`${it.infeasible.reason}（未生成代码——判定在生成之前，这正是把方案矩阵上收为裁决的意义）`}
            style={{ marginBottom: 8 }}
          />
          {it.verdict ? <VerdictCard verdict={it.verdict} /> : null}
        </div>
      );
    }
    if (it.spec) {
      // 规格卡与结果同处一个气泡：人审的是规格、验收的是结果，分两处会让人来回翻。
      // 拦截时也留在这张卡上——代码被拦说明规格与实际代码对不上，正是该改规格的时刻。
      return (
        <div>
          {it.verdict && it.specTaskId ? (
            <VerdictCard
              verdict={it.verdict}
              publishDisabled={running || busy}
              onPublish={(plan) => openPublish(it.key, it.specTaskId!, plan.plan)}
            />
          ) : it.verdict ? (
            <VerdictCard verdict={it.verdict} />
          ) : null}
          <SpecCard
            spec={it.spec}
            disabled={running || busy}
            onSubmit={(draft) =>
              it.specTaskId
                ? respec(it.key, it.specTaskId, draft)
                : Promise.resolve({ ok: false, reason: '找不到本轮任务标识，无法按规格重新生成' })
            }
          />
          {it.reviewFailed ? (
            <Alert
              type="error"
              showIcon
              message="瓮城拦截"
              description={`拦截域：${DOMAIN_LABELS.scout}审查 —— ${it.reviewReason ?? ''}（代码见中间栏）`}
            />
          ) : it.outcome ? (
            <ResultView outcome={it.outcome} caveats={it.caveats} />
          ) : (
            <Text type="secondary">{it.text ?? '摆渡与沙箱执行中…'}</Text>
          )}
        </div>
      );
    }
    if (it.outcome) {
      return (
        <div>
          {it.verdict && it.specTaskId ? (
            <VerdictCard
              verdict={it.verdict}
              publishDisabled={running || busy}
              onPublish={(plan) => openPublish(it.key, it.specTaskId!, plan.plan)}
            />
          ) : it.verdict ? (
            <VerdictCard verdict={it.verdict} />
          ) : null}
          <ResultView outcome={it.outcome} caveats={it.caveats} />
        </div>
      );
    }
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
            }}
          >
            {/* 新建对话：清空对话流与代码栏，下一次提问会开一条新会话（不写空会话） */}
            <Button type="primary" block onClick={newConversation} style={{ marginBottom: 8 }}>
              ＋ 新建对话
            </Button>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                <Link href="/settings">
                  <Button type="text" size="small" style={{ padding: '0 4px', fontSize: 12, height: 'auto' }}>
                    模型设置
                  </Button>
                </Link>
                <Button
                  type="text"
                  size="small"
                  style={{ padding: '0 4px', fontSize: 12, height: 'auto' }}
                  onClick={() => void openHistory()}
                >
                  历史对话
                </Button>
              </div>
              <Text type={uiConfigured ? 'success' : 'secondary'} style={{ fontSize: 12 }}>
                {uiConfigured ? 'UI 配置生效中' : '跟随服务端默认'}
              </Text>
            </div>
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
        <CodePanel view={codeView} onRun={(c) => void runEdited(c)} running={running} />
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
        {/* 会话头：当前对话标题（首问摘要）+ 轮次数，让「新建对话」看得出边界 */}
        <div
          style={{
            padding: '10px 16px',
            borderBottom: '1px solid var(--border-soft)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <Text strong ellipsis style={{ fontSize: 13, minWidth: 0 }}>
            {conversationTitle ?? '新对话'}
          </Text>
          <Text type="secondary" style={{ fontSize: 12, flexShrink: 0 }}>
            {items.filter((it) => it.role === 'user').length} 轮
          </Text>
        </div>
        <div style={{ flex: 1, overflowY: 'auto', padding: 16, minHeight: 0 }}>
          {items.length === 0 && (
            <Text type="secondary">新对话已就绪 · 试着问：统计各城市用户数量分布</Text>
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
      {/* 发布弹窗（B 路径）：为选定方案取一个函数名。函数名是长期对外承诺，
          服务端会按同一规则校验——这里的前端校验只为少一次徒劳往返。 */}
      <Modal
        title={`注册函数（方案：${publishTarget?.plan ?? ''}）`}
        open={publishTarget !== null}
        onOk={() => void confirmPublish()}
        onCancel={() => setPublishTarget(null)}
        okText="注册"
        cancelText="取消"
        confirmLoading={publishing}
        okButtonProps={{ disabled: !/^[a-z0-9][a-z0-9-]{1,63}$/.test(fnName.trim()) }}
        destroyOnClose
      >
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--text-secondary)' }}>
          将按该方案重新生成规格与代码，通过审查后注册进瓮城；版本号由注册表分配。注册成功后可反复调用
          POST /api/fn/{'{name}'}。
        </div>
        <Input
          value={fnName}
          onChange={(e) => setFnName(e.target.value)}
          placeholder="函数名：小写字母、数字、连字符，如 club-count-by-city"
          maxLength={64}
          onPressEnter={() => void confirmPublish()}
        />
      </Modal>
      {/* 历史对话抽屉：按会话列出（标题 / 轮次 / 状态 / 时间），点任一条整段回放，可继续编辑重跑 */}
      <Drawer
        title="历史对话"
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        width={400}
        styles={{ body: { padding: 12 } }}
      >
        {historyLoading ? (
          <div style={{ textAlign: 'center', padding: 32 }}>
            <Spin />
          </div>
        ) : conversations.length === 0 ? (
          <Empty description="暂无对话（提问成功后自动建会话）" />
        ) : (
          conversations.map((conv) => {
            const current = conv.id === conversationId;
            return (
              <div
                key={conv.id}
                onClick={() => void loadConversation(conv.id)}
                style={{
                  border: `1px solid ${current ? '#1677ff' : 'var(--border-soft)'}`,
                  borderRadius: 8,
                  padding: '10px 12px',
                  marginBottom: 8,
                  cursor: 'pointer',
                  background: 'var(--bg-card)',
                }}
              >
                <div style={{ fontSize: 13, marginBottom: 6, wordBreak: 'break-word' }}>
                  {conv.title}
                  {current && (
                    <Tag color="processing" style={{ marginLeft: 6 }}>
                      当前
                    </Tag>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <Tag style={{ margin: 0 }}>{conv.turnCount} 轮</Tag>
                  {conv.failedCount > 0 && (
                    <Tag color="error" style={{ margin: 0 }}>
                      {conv.failedCount} 次被拦截
                    </Tag>
                  )}
                  {conv.pendingCount > 0 && (
                    <Tag color="warning" style={{ margin: 0 }}>
                      {conv.pendingCount} 轮未完成
                    </Tag>
                  )}
                  {conv.lastStatus && (
                    <Tag color={STATUS_LABELS[conv.lastStatus].color} style={{ margin: 0 }}>
                      末轮{STATUS_LABELS[conv.lastStatus].text}
                    </Tag>
                  )}
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {formatTime(conv.updatedAt)}
                  </Text>
                </div>
              </div>
            );
          })
        )}
      </Drawer>
    </div>
  );
}
