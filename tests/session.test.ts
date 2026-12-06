// 会话留痕回归（FR-602 / FR-601）：裁决要能事后查到「当时判的是可行还是不可行」。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
//
// 这个文件刻意先造一个**老库**（没有 verdict_json / reason 列），再让模块打开它——
// 生产上正好有这个形态：会话库是持续写入的资产，升级不能要求用户删库。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { AlgorithmSpec, FeasibilityVerdict, IntentSpec } from '@barbican/shared';

const dir = mkdtempSync(path.join(tmpdir(), 'barbican-session-'));
const dbPath = path.join(dir, 'sessions.db');

// 老库：v3 结构（有 intent/spec，无 verdict/reason），且已有一条历史记录。
{
  const seed = new Database(dbPath);
  seed.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_ms INTEGER NOT NULL, created_at TEXT NOT NULL, updated_ms INTEGER NOT NULL);
    CREATE TABLE chat_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL UNIQUE, conversation_id TEXT,
      question TEXT NOT NULL, code TEXT NOT NULL, code_source TEXT NOT NULL DEFAULT 'llm',
      status TEXT NOT NULL DEFAULT 'pending', outcome_json TEXT, intent_json TEXT, spec_json TEXT,
      row_count INTEGER, error_domain TEXT, error_code TEXT, created_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL, duration_ms INTEGER
    );
    INSERT INTO conversations VALUES ('11111111-1111-4111-8111-111111111111','旧会话',1,'2026-01-01T00:00:00.000Z',1);
    INSERT INTO chat_records (task_id, conversation_id, question, code, code_source, status, created_ms, created_at)
      VALUES ('old-task','11111111-1111-4111-8111-111111111111','旧问题','x','mock','pending',1,'2026-01-01T00:00:00.000Z');
  `);
  seed.close();
}

process.env.SESSIONS_DB_PATH = dbPath;

// eslint-disable-next-line import/first -- 必须在设定 SESSIONS_DB_PATH 之后加载，模块打开库时才读它
import {
  getConversation,
  getRecord,
  listConversations,
  recordAsk,
  recordInfeasible,
  recordOutcome,
  SESSIONS_SCHEMA_VERSION_FOR_TEST,
} from '../apps/scout/lib/session-store.ts';

let pass = 0;
const fail: string[] = [];
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail.push(name);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const intent: IntentSpec = {
  id: 'intent-session',
  raw: '核查稀土出口配额',
  subject: { kind: 'region', identityFactors: [] },
  objective: '核查配额执行',
  outputForm: 'ranking',
  usage: 'internal-decision',
  constraints: [],
};

const specFixture: AlgorithmSpec = {
  id: 'spec-v1',
  intentId: intent.id,
  inputs: [],
  steps: [{ order: 1, action: '按地区聚合资源数', target: 'gov_resources' }],
  rules: [],
  outputSchema: [{ name: '地区', type: 'string', description: '资源所在地区' }],
  caveats: ['目录口径不代表业务事实。'],
};

const verdict: FeasibilityVerdict = {
  intentId: intent.id,
  sources: [],
  coverageRatio: 0,
  missing: ['目录无配额字段'],
  blockers: [{ kind: 'access', detail: '无该类资源' }],
  scores: { dataSupport: 0, coverage: 0, actionability: 0, complianceRisk: 0.2 },
  decision: 'infeasible',
  plans: [],
  probed: true,
};

// ─────────── 迁移：老库补列，且老记录读得出来 ───────────
{
  const old = getRecord('old-task'); // 首次访问触发 migrate
  check('迁移 老记录仍可读', old !== null && old.question === '旧问题', String(old?.question));
  check('迁移 老记录裁决为 null（表示没有记录，不是判过可行）', old?.verdict === null);
  const db = new Database(dbPath, { readonly: true });
  const cols = (db.prepare('PRAGMA table_info(chat_records)').all() as { name: string }[]).map((c) => c.name);
  db.close();
  check('迁移 已补 verdict_json 列', cols.includes('verdict_json'));
  check('迁移 已补 reason 列', cols.includes('reason'));
  check('迁移 已补 spec_source 列', cols.includes('spec_source'));
  check('迁移 结构版本已前进', SESSIONS_SCHEMA_VERSION_FOR_TEST >= 5, String(SESSIONS_SCHEMA_VERSION_FOR_TEST));
  // 老记录没有「规格来源」这个概念，按模型产出计——不能填一个空的第三种值，
  // 那会让「契约是谁定的」这个问题在历史记录上永远无解。
  check('迁移 老记录规格来源按 model 计', old?.specSource === 'model', String(old?.specSource));
  check('迁移 老记录会话归属可查', old?.conversationId === '11111111-1111-4111-8111-111111111111', String(old?.conversationId));
}

// ─────────── 不可行轮次：没有 taskId 也要能查回来 ───────────
{
  const convId = '11111111-1111-4111-8111-111111111111';
  const taskId = recordInfeasible({
    question: '稀土出口配额哪些企业超额',
    conversationId: convId,
    reason: '已判定不可行：无该类资源',
    verdict,
    intent,
  });
  check('不可行 落库返回合成 id', typeof taskId === 'string' && taskId.startsWith('feas-'), String(taskId));

  const rec = taskId ? getRecord(taskId) : null;
  check('不可行 状态为 blocked（不是 failed）', rec?.status === 'blocked', rec?.status);
  check('不可行 理由原文保留', rec?.reason === '已判定不可行：无该类资源', String(rec?.reason));
  check('不可行 裁决完整取回', rec?.verdict?.decision === 'infeasible' && rec?.verdict?.blockers.length === 1);
  check('不可行 意图一并留档', rec?.intent?.usage === 'internal-decision');
  check('不可行 没有代码（不伪造一份）', rec?.code === '', JSON.stringify(rec?.code));

  const conv = getConversation(convId);
  check('不可行 进入会话回放', conv?.records.some((r) => r.status === 'blocked') === true);
  const last = listConversations()[0];
  check('不可行 会话末态为 blocked', last?.lastStatus === 'blocked', String(last?.lastStatus));
}

// ─────────── 可行轮次：裁决随轮次走，且不被结果回填冲掉 ───────────
{
  const question = '进口商生意好做吗';
  const convId = '11111111-1111-4111-8111-111111111111';
  recordAsk({
    taskId: 'ask-task-1',
    question,
    code: 'export default [];',
    source: 'mock',
    conversationId: convId,
    intent,
    verdict: { ...verdict, decision: 'partial', missing: [], blockers: [] },
  });
  const before = getRecord('ask-task-1');
  check('可行 写入后为 pending', before?.status === 'pending', before?.status);
  check('可行 裁决已留档', before?.verdict?.decision === 'partial', String(before?.verdict?.decision));

  recordOutcome('ask-task-1', { ok: true, taskId: 'ask-task-1', rows: [{ a: 1 }], caveats: [] });
  const after = getRecord('ask-task-1');
  check('可行 结果回填后裁决仍在', after?.verdict?.decision === 'partial');
  check('可行 状态转为 done', after?.status === 'done', after?.status);

  // 规格来源：人改过的规格要能和模型产出区分开。契约由谁定，事后必须答得出——
  // 「人改过契约」不等于「人审过算法」，两者责任不同，不能糊成一句。
  recordAsk({
    taskId: 'ask-task-edited',
    question,
    code: 'export default [];',
    source: 'llm',
    conversationId: convId,
    intent,
    spec: { ...specFixture, id: 'spec-v2', revisedFrom: 'spec-v1' },
    specSource: 'edited',
    verdict,
  });
  const editedRec = getRecord('ask-task-edited');
  check('规格来源 edited 落库', editedRec?.specSource === 'edited', String(editedRec?.specSource));
  check('规格版本链可取回', editedRec?.spec?.revisedFrom === 'spec-v1', String(editedRec?.spec?.revisedFrom));
  check('默认规格来源为 model', after?.specSource === 'model', String(after?.specSource));

  // 回填只作用于 pending：给 blocked 记录喂一个结果，状态不能被改写成 done——
  // 否则「当时判过不可行」的痕迹会被一次误投的结果抹掉。
  const blocked = getConversation(convId)?.records.find((r) => r.status === 'blocked');
  if (blocked) {
    recordOutcome(blocked.taskId, { ok: true, taskId: blocked.taskId, rows: [], caveats: [] });
    check('不可行 不被结果回填覆盖', getRecord(blocked.taskId)?.status === 'blocked');
  } else {
    check('不可行 记录存在（前置）', false);
  }
}

console.log(`\n通过 ${pass} 项，失败 ${fail.length} 项`);
if (fail.length) {
  for (const f of fail) console.log(`  - ${f}`);
  process.exit(1);
}
