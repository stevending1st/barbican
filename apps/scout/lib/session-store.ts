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
import type { TaskOutcome } from '@barbican/shared';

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
  const hasColumn = cols.some((c) => c.name === 'conversation_id');
  if (!hasColumn) {
    db.exec('ALTER TABLE chat_records ADD COLUMN conversation_id TEXT');
    log('已迁移：chat_records 增加 conversation_id 列');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_conversation ON chat_records (conversation_id, created_ms)');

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
export type RecordStatus = 'pending' | 'done' | 'failed';

export interface ChatRecordSummary {
  taskId: string;
  question: string;
  codeSource: CodeSource;
  status: RecordStatus;
  rowCount: number | null;
  errorDomain: string | null;
  errorCode: string | null;
  createdAt: string;
  durationMs: number | null;
}

export interface ChatRecordDetail extends ChatRecordSummary {
  code: string;
  outcome: TaskOutcome | null;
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
const SCHEMA_VERSION = 2; // 2 = 引入 conversations 会话分组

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
    const file = path.join(resolveRepoRoot(), DB_RELATIVE_PATH);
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

/** 投递成功后落一条 pending 记录（同一 taskId 重复调用安全）。
 *  conversationId 为空时该轮不计入任何会话（属于异常路径，不阻断记录本身）。 */
export function recordAsk(input: {
  taskId: string;
  question: string;
  code: string;
  source: CodeSource;
  conversationId?: string | null;
}): void {
  const db = getDb();
  if (!db) return;
  try {
    const now = Date.now();
    const code = input.code.length > MAX_CODE_BYTES ? input.code.slice(0, MAX_CODE_BYTES) : input.code;
    db.prepare(
      `INSERT INTO chat_records (task_id, conversation_id, question, code, code_source, status, created_ms, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
       ON CONFLICT(task_id) DO NOTHING`,
    ).run(input.taskId, input.conversationId ?? null, input.question, code, input.source, now, new Date(now).toISOString());
    if (input.conversationId) {
      db.prepare('UPDATE conversations SET updated_ms = ? WHERE id = ?').run(now, input.conversationId);
    }
  } catch (err) {
    log(`写入失败（taskId=${input.taskId}）：${err instanceof Error ? err.message : String(err)}`);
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
  question: string;
  code: string;
  code_source: CodeSource;
  status: RecordStatus;
  outcome_json: string | null;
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
        `SELECT task_id, question, '' AS code, code_source, status, outcome_json, row_count,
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

/** 单条详情：含代码与执行结果，供界面回放。 */
export function getRecord(taskId: string): ChatRecordDetail | null {
  const db = getDb();
  if (!db) return null;
  try {
    const r = db.prepare('SELECT * FROM chat_records WHERE task_id = ?').get(taskId) as RawRow | undefined;
    if (!r) return null;
    return {
      ...toSummary(r),
      code: r.code,
      outcome: r.outcome_json ? (JSON.parse(r.outcome_json) as TaskOutcome) : null,
    };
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
      records: rows.map((r) => ({
        ...toSummary(r),
        code: r.code,
        outcome: r.outcome_json ? (JSON.parse(r.outcome_json) as TaskOutcome) : null,
      })),
    };
  } catch (err) {
    log(`会话详情读取失败（id=${id}）：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
