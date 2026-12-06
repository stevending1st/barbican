/** 会话历史持久化（独立库 data/sessions.db，斥候域自有资产）。
 *
 *  为什么不在 demo.db：demo.db 属瓮城数据域，斥候不得直连写入——会话属交互侧留痕，
 *  与业务数据物理隔离，删库不影响业务，也不扩大数据域暴露面。
 *
 *  两级结构：conversations（一次「新建对话」= 一个会话）→ chat_records（该会话里的每一轮问答）。
 *  会话按需创建：只有投递成功才建会话，所以不会留下空会话；标题取首个问题。
 *
 *  写入分两段（与既有异步链路对齐）：
 *   - POST /api/ask、/api/run 投递成功后写入 question + code（status=pending）；
 *   - GET /api/result/{taskId} 首次拿到结果时回填 outcome（幂等：仅 pending 可更新）。
 *  超时不回填的记录会停在 pending，正好标识"未完成"，不伪造结果。
 *
 *  失败容忍：记录失败只打日志、绝不抛给业务层——留痕不能把主链路拖垮。 */
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { resolveRepoRoot } from '@barbican/shared/node';
import type { AlgorithmSpec, FeasibilityVerdict, IntentSpec, RegisterEnvelope, TaskOutcome } from '@barbican/shared';

const DB_RELATIVE_PATH = path.join('data', 'sessions.db');
const MAX_CODE_BYTES = 64 * 1024; // 与城门投递上限同量级，防止异常代码撑爆库
const MAX_TITLE_CHARS = 40; // 会话标题（取首问）截断长度，超出加省略号
const LEGACY_CONVERSATION_TITLE = '早期对话（自动归并）';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL UNIQUE,
  conversation_id TEXT,
  question TEXT NOT NULL,
  code TEXT NOT NULL,
  code_source TEXT NOT NULL DEFAULT 'llm',
  status TEXT NOT NULL DEFAULT 'pending',
  outcome_json TEXT,
  -- FR-601/603：这一轮实际采用的意图规格与算法规格。留档的意义在于事后能回答
  -- 「当时按什么理解执行的」——模型现在怎么理解不重要，当时怎么理解才重要。
  intent_json TEXT,
  spec_json TEXT,
  -- 这一轮的算法规格是模型产出的，还是人在界面上改过的。留档的意义：契约由谁定，
  -- 事后必须答得出。人改过契约不等于人审过算法，两者责任不同，不能糊成一句。
  spec_source TEXT NOT NULL DEFAULT 'model',
  -- FR-602：这一轮的可行性裁决。留档的意义是事后能回答「当时判的是可行还是不可行」——
  -- 裁决是执行前的一个判断，判错了要在事后能查到，而不是只剩一份已经跑完的结果。
  verdict_json TEXT,
  -- 判定不可行时的理由原文（由裁决的 blockers/missing 拼成）。存原文而不是事后重拼：
  -- 拼法一旦调整，重拼会让历史记录改口，而这条记录的用途恰恰是「当时是这么说的」。
  reason TEXT,
  row_count INTEGER,
  error_domain TEXT,
  error_code TEXT,
  created_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_chat_created ON chat_records (created_ms DESC);
`;

/** 增量迁移：老库的 chat_records 没有 conversation_id 列（CREATE TABLE IF NOT EXISTS 不会补列）。
 *  顺序要紧：先补列，再建依赖该列的索引，最后把无归属的历史记录归并成一条会话——
 *  否则历史列表里会散出一堆单轮对话，反而比改造前更难读。同一批迁移重复执行安全。 */
function migrate(db: Database.Database): void {
  const cols = db.prepare('PRAGMA table_info(chat_records)').all() as { name: string }[];
  const has = (name: string): boolean => cols.some((c) => c.name === name);

  if (!has('conversation_id')) {
    db.exec('ALTER TABLE chat_records ADD COLUMN conversation_id TEXT');
    log('已迁移：chat_records 增加 conversation_id 列');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_conversation ON chat_records (conversation_id, created_ms)');

  // v3：意图与算法规格；v4：可行性裁决；v5：规格来源（模型 / 人改）。
  // 缺列时写入会静默失败（no such column），所以必须显式补。
  for (const col of ['intent_json', 'spec_json', 'verdict_json', 'reason']) {
    if (!has(col)) {
      db.exec(`ALTER TABLE chat_records ADD COLUMN ${col} TEXT`);
      log(`已迁移：chat_records 增加 ${col} 列`);
    }
  }
  // spec_source 有 NOT NULL 与缺省值：ALTER 时 SQLite 要求带常量缺省，否则老行无法填值。
  if (!has('spec_source')) {
    db.exec(`ALTER TABLE chat_records ADD COLUMN spec_source TEXT NOT NULL DEFAULT 'model'`);
    log('已迁移：chat_records 增加 spec_source 列（历史记录按模型产出计）');
  }
  // v6：函数名。注册轮（B 路径）留档它属于哪个函数——「改代码重发新版本」要按函数名
  // 找回最近一次注册的制品来重建信封，域隔离决定了斥候不能去读瓮城注册表。
  if (!has('fn_name')) {
    db.exec('ALTER TABLE chat_records ADD COLUMN fn_name TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_chat_fn ON chat_records (fn_name, created_ms DESC)');
    log('已迁移：chat_records 增加 fn_name 列');
  }
  if (!has('manifest_json')) {
    db.exec('ALTER TABLE chat_records ADD COLUMN manifest_json TEXT');
    log('已迁移：chat_records 增加 manifest_json 列');
  }

  const orphan = db
    .prepare('SELECT COUNT(*) AS c, MIN(created_ms) AS first_ms FROM chat_records WHERE conversation_id IS NULL')
    .get() as { c: number; first_ms: number | null };
  if (orphan.c === 0) return;
  const id = randomUUID();
  const now = Date.now();
  const firstMs = orphan.first_ms ?? now;
  db.prepare('INSERT INTO conversations (id, title, created_ms, created_at, updated_ms) VALUES (?, ?, ?, ?, ?)').run(
    id,
    LEGACY_CONVERSATION_TITLE,
    firstMs,
    new Date(firstMs).toISOString(),
    now,
  );
  db.prepare('UPDATE chat_records SET conversation_id = ? WHERE conversation_id IS NULL').run(id);
  log(`已归并 ${orphan.c} 条早期记录到会话「${LEGACY_CONVERSATION_TITLE}」`);
}

export type CodeSource = 'llm' | 'mock' | 'edited';
/** 算法规格的来源：model=段 3 生成；edited=人在界面上改过后重新生成。
 *  两者都要留档——「契约是谁定的」与「代码是谁写的」是两个不同的问题。 */
export type SpecSource = 'model' | 'edited';
/** pending=已投递未回填；done=执行完成；failed=执行被拦；blocked=判定不可行，未投递。
 *  blocked 与 failed 必须分开：前者是「我们没让它跑」，后者是「跑起来被拒」，两者的
 *  事后追问完全不同（一个问「为什么判不可行」，一个问「哪道闸拒的」）。 */
export type RecordStatus = 'pending' | 'done' | 'failed' | 'blocked';

export interface ChatRecordSummary {
  taskId: string;
  question: string;
  codeSource: CodeSource;
  /** 这一轮算法规格的来源（model / edited）。老记录按 model 计。 */
  specSource: SpecSource;
  status: RecordStatus;
  rowCount: number | null;
  errorDomain: string | null;
  errorCode: string | null;
  createdAt: string;
  durationMs: number | null;
}

export interface ChatRecordDetail extends ChatRecordSummary {
  code: string;
  /** 该轮所属会话（老记录可能为 null）。规格编辑重跑要续写同一段对话，得知道它归哪。 */
  conversationId: string | null;
  outcome: TaskOutcome | null;
  /** 当时采用的意图规格（段1）。老记录为 null。 */
  intent: IntentSpec | null;
  /** 当时采用的算法规格（段3）。老记录为 null。 */
  spec: AlgorithmSpec | null;
  /** 当时的可行性裁决（段2）。老记录与未做裁决的轮次为 null——
   *  null 表示「没有记录」，不等于「判过可行」。 */
  verdict: FeasibilityVerdict | null;
  /** 注册轮（B 路径）的函数名；执行轮为 null。 */
  fnName: string | null;
  /** 状态 blocked 时的理由原文（其余为 null）。 */
  reason: string | null;
}

/** 会话摘要：一次「新建对话」= 一条，列表页按最后活跃时间倒序。 */
export interface ConversationSummary {
  id: string;
  title: string;
  turnCount: number;
  failedCount: number;
  pendingCount: number;
  lastStatus: RecordStatus | null;
  updatedAt: string;
}

export interface ConversationDetail {
  id: string;
  title: string;
  createdAt: string;
  records: ChatRecordDetail[];
}

const log = (...args: unknown[]) => console.log('[会话库]', ...args);

/** 会话 id 形态校验：它与 taskId 同源（randomUUID），严格校验可挡住路径穿越式拼接与脏参数。 */
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isConversationId(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_RE.test(value);
}

/** 单例：dev 热重载会重复求值模块，用 globalThis 挂载避免反复打开同一文件。
 *  注意：持有者跨热重载存活，所以「结构版本」也要挂在它上面——否则本模块升级后
 *  连接仍是旧结构，migrate 永远不会补列（表现为写入静默失败：no such column）。 */
const SCHEMA_VERSION = 6; // 2 = 会话分组；3 = 意图与算法规格；4 = 可行性裁决；5 = 规格来源；6 = 函数名
/** 仅供测试断言结构版本已前进；运行时代码不得依赖此值。 */
export const SESSIONS_SCHEMA_VERSION_FOR_TEST = SCHEMA_VERSION;

type DbHolder = { db: Database.Database | null; broken: boolean; version: number };
const holder: DbHolder = ((globalThis as unknown as { __chatDb?: DbHolder }).__chatDb ??= {
  db: null,
  broken: false,
  version: 0,
});

function getDb(): Database.Database | null {
  if (holder.db) {
    // 热重载后代码结构可能已变：版本不一致就补建表 + 补迁移，避免重启才能生效。
    // 两条路径都必须先 exec(SCHEMA)——只补列会让新表缺失（历史教训：conversations 建不出来）。
    if (holder.version !== SCHEMA_VERSION) {
      try {
        holder.db.exec(SCHEMA);
        migrate(holder.db);
        holder.version = SCHEMA_VERSION;
      } catch (err) {
        log(`热更新迁移失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return holder.db;
  }
  if (holder.broken) return null; // 打开失败后不再重试，避免每次请求都踩同一个坑
  try {
    // SESSIONS_DB_PATH 仅供测试指向临时库（默认落 data/sessions.db）：会话库是真实资产，
    // 测试不该往里写记录——历史列表会多出一堆演示噪声，且测试之间互相污染。
    const file = process.env.SESSIONS_DB_PATH
      ? path.resolve(process.env.SESSIONS_DB_PATH)
      : path.join(resolveRepoRoot(), DB_RELATIVE_PATH);
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const db = new Database(file);
    db.pragma('journal_mode = WAL'); // 并发读 + 前端轮询写入不互锁
    db.exec(SCHEMA);
    migrate(db);
    holder.db = db;
    holder.version = SCHEMA_VERSION;
    log(`已就绪：${file}`);
    return db;
  } catch (err) {
    holder.broken = true;
    log(`初始化失败，本次运行不再记录：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** 由首问生成会话标题：压平换行、截断，避免列表里出现多行标题。 */
function titleFromQuestion(question: string): string {
  const flat = question.replace(/\s+/g, ' ').trim();
  if (!flat) return '未命名对话';
  return flat.length > MAX_TITLE_CHARS ? `${flat.slice(0, MAX_TITLE_CHARS)}…` : flat;
}

/** 新建会话并返回 id（失败返回 null：留痕旁路不可影响主链路）。 */
export function createConversation(question: string): string | null {
  const db = getDb();
  if (!db) return null;
  try {
    const id = randomUUID();
    const now = Date.now();
    db.prepare('INSERT INTO conversations (id, title, created_ms, created_at, updated_ms) VALUES (?, ?, ?, ?, ?)').run(
      id,
      titleFromQuestion(question),
      now,
      new Date(now).toISOString(),
      now,
    );
    return id;
  } catch (err) {
    log(`新建会话失败：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** 取用或新建会话：前端带上已有 id 就续写，否则开一条新会话（标题取本次问题）。 */
export function ensureConversation(question: string, conversationId?: string | null): string | null {
  if (conversationId) {
    const db = getDb();
    if (!db) return null;
    try {
      const row = db.prepare('SELECT id FROM conversations WHERE id = ?').get(conversationId) as
        | { id: string }
        | undefined;
      if (row) return row.id; // 续写既有会话
    } catch (err) {
      log(`会话查询失败（id=${conversationId}）：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return createConversation(question);
}

/** 结构化 IR 序列化：超限置 null 而不是截断——半截 JSON 解析不出来，反而更误导。 */
function safeJson(value: unknown, maxBytes = 32 * 1024): string | null {
  if (!value) return null;
  try {
    const s = JSON.stringify(value);
    return Buffer.byteLength(s, 'utf8') > maxBytes ? null : s;
  } catch {
    return null;
  }
}

/** 投递成功后落一条 pending 记录（同一 taskId 重复调用安全）。
 *  conversationId 为空时该轮不计入任何会话（属于异常路径，不阻断记录本身）。
 *  intent/spec 是这一轮实际生效的段1、段3 产物：没有它们，历史回放只剩一段代码，
 *  事后无从判断「当时是按什么理解执行的」。 */
export function recordAsk(input: {
  taskId: string;
  question: string;
  code: string;
  source: CodeSource;
  conversationId?: string | null;
  intent?: IntentSpec | null;
  spec?: AlgorithmSpec | null;
  /** 规格来源：规格编辑重跑走 'edited'，其余按 'model'。 */
  specSource?: SpecSource;
  verdict?: FeasibilityVerdict | null;
  /** 注册轮（B 路径）专用：本轮登记的是哪个函数。执行轮恒为空。 */
  fnName?: string | null;
  /** 注册轮（B 路径）专用：本轮登记的函数 manifest（对外承诺：入参/输出/边界声明）。
   *  原样留档而不是从 spec 重拼——「重发新版本」必须沿用同一份承诺，重拼等于允许改口。 */
  manifest?: unknown;
}): void {
  const db = getDb();
  if (!db) return;
  try {
    const now = Date.now();
    const code = input.code.length > MAX_CODE_BYTES ? input.code.slice(0, MAX_CODE_BYTES) : input.code;
    db.prepare(
      `INSERT INTO chat_records (task_id, conversation_id, question, code, code_source, status, intent_json, spec_json, spec_source, verdict_json, fn_name, manifest_json, created_ms, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO NOTHING`,
    ).run(
      input.taskId,
      input.conversationId ?? null,
      input.question,
      code,
      input.source,
      safeJson(input.intent),
      safeJson(input.spec),
      input.specSource ?? 'model',
      safeJson(input.verdict),
      input.fnName ?? null,
      safeJson(input.manifest),
      now,
      new Date(now).toISOString(),
    );
    if (input.conversationId) {
      db.prepare('UPDATE conversations SET updated_ms = ? WHERE id = ?').run(now, input.conversationId);
    }
  } catch (err) {
    log(`写入失败（taskId=${input.taskId}）：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 判为不可行：本轮**没有投递**，所以没有真实 taskId，也永远不会有结果轮询。
 *
 *  为什么要单独记：这是被系统拦下的一个需求，恰恰是最需要留档的一类——事后追问
 *  「你们当时为什么说做不了」若查不到，这套裁决就等于没有发生过。合成 taskId 加
 *  `feas-` 前缀，明确它不对应任何执行；status=blocked 让回放与统计能和「执行被拦」
 *  区分开，前端也不会为它开轮询。 */
export function recordInfeasible(input: {
  question: string;
  conversationId?: string | null;
  reason: string;
  verdict: FeasibilityVerdict;
  intent?: IntentSpec | null;
}): string | null {
  const db = getDb();
  if (!db) return null;
  const taskId = `feas-${randomUUID()}`;
  try {
    const now = Date.now();
    db.prepare(
      `INSERT INTO chat_records (task_id, conversation_id, question, code, code_source, status, intent_json, verdict_json, reason, created_ms, created_at)
       VALUES (?, ?, ?, '', 'llm', 'blocked', ?, ?, ?, ?, ?)`,
    ).run(
      taskId,
      input.conversationId ?? null,
      input.question,
      safeJson(input.intent),
      safeJson(input.verdict),
      input.reason.slice(0, 2000),
      now,
      new Date(now).toISOString(),
    );
    if (input.conversationId) {
      db.prepare('UPDATE conversations SET updated_ms = ? WHERE id = ?').run(now, input.conversationId);
    }
    return taskId;
  } catch (err) {
    log(`写入失败（不可行轮次）：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** 首次拿到结果时回填（幂等：仅 pending 可更新，多次轮询不会覆盖）。 */
export function recordOutcome(taskId: string, outcome: TaskOutcome): void {
  const db = getDb();
  if (!db) return;
  try {
    const row = db.prepare('SELECT created_ms FROM chat_records WHERE task_id = ?').get(taskId) as
      | { created_ms: number }
      | undefined;
    if (!row) return; // 非本库记录（如手工注入的任务）不占用
    const now = Date.now();
    const ok = outcome.ok;
    db.prepare(
      `UPDATE chat_records
          SET status = ?, outcome_json = ?, row_count = ?, error_domain = ?, error_code = ?, duration_ms = ?
        WHERE task_id = ? AND status = 'pending'`,
    ).run(
      ok ? 'done' : 'failed',
      JSON.stringify(outcome),
      ok ? outcome.rows.length : null,
      ok ? null : (outcome.domain ?? null),
      ok ? null : outcome.code,
      now - row.created_ms,
      taskId,
    );
  } catch (err) {
    log(`回填失败（taskId=${taskId}）：${err instanceof Error ? err.message : String(err)}`);
  }
}

type RawRow = {
  task_id: string;
  conversation_id?: string | null;
  question: string;
  code: string;
  code_source: CodeSource;
  spec_source?: SpecSource | null;
  status: RecordStatus;
  outcome_json: string | null;
  intent_json?: string | null;
  spec_json?: string | null;
  verdict_json?: string | null;
  fn_name?: string | null;
  manifest_json?: string | null;
  reason?: string | null;
  row_count: number | null;
  error_domain: string | null;
  error_code: string | null;
  created_at: string;
  duration_ms: number | null;
};

function toSummary(r: RawRow): ChatRecordSummary {
  return {
    taskId: r.task_id,
    question: r.question,
    codeSource: r.code_source,
    specSource: r.spec_source === 'edited' ? 'edited' : 'model',
    status: r.status,
    rowCount: r.row_count,
    errorDomain: r.error_domain,
    errorCode: r.error_code,
    createdAt: r.created_at,
    durationMs: r.duration_ms,
  };
}

/** 历史列表：新到旧，不含代码与结果全文（列表页只要摘要）。 */
export function listRecords(limit = 50): ChatRecordSummary[] {
  const db = getDb();
  if (!db) return [];
  try {
    const capped = Math.min(Math.max(limit, 1), 200);
    const rows = db
      .prepare(
        `SELECT task_id, question, '' AS code, code_source, spec_source, status, outcome_json, row_count,
                error_domain, error_code, created_at, duration_ms
           FROM chat_records ORDER BY created_ms DESC LIMIT ?`,
      )
      .all(capped) as RawRow[];
    return rows.map(toSummary);
  } catch (err) {
    log(`列表读取失败：${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

const parseJson = <T>(s: string | null | undefined): T | null => {
  if (!s) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
};

/** 行 → 详情。getRecord 与 getConversation 共用，避免两处各解析一遍 JSON
 *  （历史教训：加字段时只改了一处，另一处静默少字段）。 */
function toDetail(r: RawRow): ChatRecordDetail {
  return {
    ...toSummary(r),
    code: r.code,
    conversationId: r.conversation_id ?? null,
    outcome: parseJson<TaskOutcome>(r.outcome_json),
    intent: parseJson<IntentSpec>(r.intent_json),
    spec: parseJson<AlgorithmSpec>(r.spec_json),
    verdict: parseJson<FeasibilityVerdict>(r.verdict_json),
    fnName: r.fn_name ?? null,
    reason: r.reason ?? null,
  };
}

/** 单条详情：含代码与执行结果，供界面回放。 */
export function getRecord(taskId: string): ChatRecordDetail | null {
  const db = getDb();
  if (!db) return null;
  try {
    const r = db.prepare('SELECT * FROM chat_records WHERE task_id = ?').get(taskId) as RawRow | undefined;
    return r ? toDetail(r) : null;
  } catch (err) {
    log(`详情读取失败（taskId=${taskId}）：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

type RawConversation = {
  id: string;
  title: string;
  turns: number;
  failed: number | null;
  pending: number | null;
  last_status: RecordStatus | null;
  updated_ms: number;
};

/** 会话列表：按最后活跃时间倒序。统计列用 LEFT JOIN 聚合，避免 N+1 查询。 */
export function listConversations(limit = 50): ConversationSummary[] {
  const db = getDb();
  if (!db) return [];
  try {
    const capped = Math.min(Math.max(limit, 1), 200);
    const rows = db
      .prepare(
        `SELECT c.id, c.title, c.updated_ms,
                COUNT(r.id) AS turns,
                SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN r.status = 'pending' THEN 1 ELSE 0 END) AS pending,
                (SELECT r2.status FROM chat_records r2 WHERE r2.conversation_id = c.id
                  ORDER BY r2.created_ms DESC LIMIT 1) AS last_status
           FROM conversations c
           LEFT JOIN chat_records r ON r.conversation_id = c.id
          GROUP BY c.id
          ORDER BY c.updated_ms DESC
          LIMIT ?`,
      )
      .all(capped) as RawConversation[];
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      turnCount: r.turns,
      failedCount: r.failed ?? 0,
      pendingCount: r.pending ?? 0,
      lastStatus: r.last_status,
      updatedAt: new Date(r.updated_ms).toISOString(),
    }));
  } catch (err) {
    log(`会话列表读取失败：${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** 会话详情：每一轮含代码与结果，按时间正序排列（界面据此顺序回放）。 */
export function getConversation(id: string, maxTurns = 100): ConversationDetail | null {
  const db = getDb();
  if (!db) return null;
  try {
    const conv = db.prepare('SELECT id, title, created_at FROM conversations WHERE id = ?').get(id) as
      | { id: string; title: string; created_at: string }
      | undefined;
    if (!conv) return null;
    const rows = db
      .prepare('SELECT * FROM chat_records WHERE conversation_id = ? ORDER BY created_ms ASC LIMIT ?')
      .all(id, maxTurns) as RawRow[];
    return {
      id: conv.id,
      title: conv.title,
      createdAt: conv.created_at,
      records: rows.map(toDetail),
    };
  } catch (err) {
    log(`会话详情读取失败（id=${id}）：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** 按函数名取最近一次**注册成功**的轮次（B 路径「改代码重发新版本」的依据）。
 *  republish 要用它重建注册信封：域隔离决定斥候不读瓮城注册表，函数对外承诺的
 *  manifest 以留档为准（原样复用，不从 spec 重拼——重拼等于允许改口）。
 *  取不到（从未注册 / 最近一次没成功）返回 null，由调用方拒绝——
 *  没成功过就「改版本」等于凭空造承诺。 */
export function getLatestFunctionRecord(
  fnName: string,
): { record: ChatRecordDetail; manifest: RegisterEnvelope['manifest'] } | null {
  const db = getDb();
  if (!db) return null;
  try {
    const rows = db
      .prepare(
        `SELECT * FROM chat_records
          WHERE fn_name = ? AND status = 'done' AND manifest_json IS NOT NULL
          ORDER BY created_ms DESC LIMIT 1`,
      )
      .all(fnName) as RawRow[];
    const r = rows[0];
    if (!r) return null;
    const manifest = parseJson<RegisterEnvelope['manifest']>(r.manifest_json);
    const detail = toDetail(r);
    // done 不一定注册成功：一次性执行轮也可能是 done。必须有 registered 回执才算。
    const registered = detail.outcome?.ok ? detail.outcome.registered : undefined;
    if (!manifest || !registered) return null;
    return { record: detail, manifest };
  } catch (err) {
    log(`函数留档读取失败（fn=${fnName}）：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** 仅供测试：关闭连接（避免测试进程挂着 WAL 文件不释放，临时目录删不掉）。 */
export function closeSessionsForTest(): void {
  if (holder.db) {
    holder.db.close();
    holder.db = null;
    holder.version = 0;
  }
}
