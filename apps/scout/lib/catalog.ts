/** 段 1.5 数据侦察（域 1 侧）：问题 → 检索词 → catalog-search 探针 → 相关数据行 → 提示词块。
 *
 *  为什么有这一段：此前方案与规格建立在「只看表结构猜字段」上——AI 想要什么，就假设库里有什么。
 *  现在分析顺序掉头：先把库里与问题相关的**真实条目**取回来（资源名、字段清单、描述摘录），
 *  AI 拿着用户问题和这些数据判断「哪些内容对回答有用」，方案里的字段词必须落到真实资源上。
 *
 *  三域约束不变：检索代码在域 3 沙箱执行（catalog-search@1.0.0，平台自有制品），
 *  域 1 只经签名通道拿到结果行，不直接碰库。检索失败不阻断流程，但必须如实降级——
 *  方案声明退回「仅凭表结构」，裁决备注里说清「这次没带数据」，绝不冒充看过。
 */
import {
  CATALOG_SEARCH_MAX_KEYWORDS,
  CATALOG_SEARCH_MAX_ROWS,
  CATALOG_SEARCH_SERVICE,
  encodeCatalogSearchRequest,
  parseCatalogRows,
  type CallEnvelope,
  type CatalogRow,
} from '@barbican/shared';
import { chatComplete, resolveLlm } from './llm';
import type { LlmOverride } from './llm-config';
import { extractJsonObject } from './json';
import { readOutcome } from './result-store';
import { signAndDeliverCall } from './sign-deliver';
import { MOCK_PLAN_SETS, POLL_MS, PROBE_TIMEOUT_MS } from './feasibility';

const log = (...args: unknown[]): void => console.log('[斥候]', ...args);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 检索词声明提示词：只提取，不展开业务。检索词是用来 LIKE 目录的，写成短语反而命不中。 */
export const KEYWORD_SYSTEM_PROMPT = [
  '你是数据检索词提取器。从用户问题中提取用于检索政务数据目录的关键词，只输出 JSON。',
  '输出：{ "keywords": ["词1", "词2"] }',
  '规则：',
  '1. 3~8 个词；每个词 2~10 个汉字的业务词（如「进出口」「通关」「企业信用」），不要短语、不要句子。',
  '2. 覆盖问题的领域词与同义词（如「做外贸」→ 进出口/外贸/海关/口岸）。',
  '3. 不要输出解释。',
].join('\n');

/** 检索词上限（字符）：与 shared 的编码闸一致，提前收口让模型输出可预期。 */
const KEYWORD_MAX_CHARS = 40;

/** 从问题提取检索词。mock 模式没有自由文本补全能力：直接取演示夹具的领域关键词
 *  （它们按 demo.db 实测选取）；夹具也没命中的问题（如用户表统计）跳过检索。 */
async function extractKeywords(question: string, override?: LlmOverride): Promise<{ keywords: string[]; reason?: string }> {
  const llm = resolveLlm(override);
  if (llm.provider === 'mock') {
    const fixture = MOCK_PLAN_SETS.find((f) => f.keywords.test(question));
    return fixture
      ? { keywords: fixture.planSet.keywords }
      : { keywords: [], reason: 'mock 夹具未命中该问题，跳过数据侦察' };
  }
  try {
    const raw = await chatComplete(KEYWORD_SYSTEM_PROMPT, [`用户问题：${question}`, '只输出 JSON：'].join('\n'), override);
    const parsed = extractJsonObject(raw) as { keywords?: unknown } | null;
    const words = Array.isArray(parsed?.keywords)
      ? [...new Set(parsed.keywords.map((w) => String(w).trim()).filter(Boolean))]
          .map((w) => w.slice(0, KEYWORD_MAX_CHARS))
          .slice(0, CATALOG_SEARCH_MAX_KEYWORDS)
      : [];
    if (words.length === 0) return { keywords: [], reason: '模型没有给出检索词' };
    return { keywords: words };
  } catch (err) {
    return { keywords: [], reason: `检索词提取失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

/** 调 catalog-search：签名投递后等结果文件（与探针同一等待口径，共用常量）。 */
async function runCatalogSearchProbe(request: string): Promise<{ ok: boolean; rows: CatalogRow[]; reason?: string }> {
  let taskId: string;
  try {
    const envelope: CallEnvelope = {
      kind: 'call',
      service: CATALOG_SEARCH_SERVICE.name,
      version: CATALOG_SEARCH_SERVICE.version,
      params: { request },
    };
    taskId = signAndDeliverCall(envelope).taskId;
  } catch (err) {
    return { ok: false, rows: [], reason: `检索投递失败：${err instanceof Error ? err.message : String(err)}` };
  }

  const deadline = Date.now() + PROBE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const outcome = readOutcome(taskId);
    if (outcome) {
      if (!outcome.ok) return { ok: false, rows: [], reason: `检索执行失败（${outcome.code}）：${outcome.message}` };
      return { ok: true, rows: parseCatalogRows(outcome.rows) };
    }
    await sleep(POLL_MS);
  }
  return { ok: false, rows: [], reason: `检索超时（${PROBE_TIMEOUT_MS}ms）未返回结果` };
}

export interface CatalogSearchOutcome {
  ok: boolean;
  rows: CatalogRow[];
  /** 实际使用的检索词（诊断与日志用）。 */
  keywords: string[];
  /** ok=false 或 0 命中时说明原因——降级必须留痕，不能静默。 */
  reason?: string;
}

/** 段 1.5 主入口。永不抛错：检索失败是一种需要如实降级的结果，不是异常。 */
export async function runCatalogSearch(question: string, override?: LlmOverride): Promise<CatalogSearchOutcome> {
  const { keywords, reason: kwReason } = await extractKeywords(question, override);
  if (keywords.length === 0) return { ok: false, rows: [], keywords: [], reason: kwReason };

  const encoded = encodeCatalogSearchRequest({ keywords, limit: CATALOG_SEARCH_MAX_ROWS });
  if (!encoded.ok) return { ok: false, rows: [], keywords, reason: encoded.reason };

  const probe = await runCatalogSearchProbe(encoded.request);
  if (!probe.ok) return { ok: false, rows: [], keywords, reason: probe.reason };
  if (probe.rows.length === 0) return { ok: false, rows: [], keywords, reason: '数据目录中未检索到相关资源' };
  return { ok: true, rows: probe.rows, keywords };
}
