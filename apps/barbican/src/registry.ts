/** 函数注册表（流水线段 4 的持久层）：制品通过准入门槛后才被托管，之后可被反复调用。
 *
 *  为什么注册表必须存在：这个系统对外卖的是函数，不是数据。数据要么公开、要么申请，
 *  都不归平台所有；只有函数是平台自己沉淀的资产。没有注册表，每次需求都从零生成，
 *  既无法复用、无法版本化，也无法追究「上次给用户的那个结论是哪份代码算的」。
 *
 *  库文件独立于 demo.db：demo.db 是数据域资产（瓮城只读），注册表是平台制品资产，
 *  两者生命周期与权限完全不同，混在一起会让「数据不出域」的边界变模糊。
 *
 *  失败容忍：注册表故障不应让执行链路挂掉——调用方读不到就当作「无注册记录」处理。 */
import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  ENV_KEYS,
  PIPELINE_LIMITS,
  type AdmissionResult,
  type AttestationRef,
  type FunctionArtifact,
  type FunctionManifest,
  type Quota,
  type ServiceInstance,
  type ServiceStatus,
} from '@barbican/shared';
import { resolveRepoRoot } from '@barbican/shared/node';
import { admitFunction, deriveDeterminism, hashArtifact } from './admission.js';

const REGISTRY_RELATIVE_PATH = path.join('data', 'registry.db');

/** 制品资产表。code 与 manifest 全部落库，保证任意历史版本可复现、可重放。 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS functions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  spec_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  artifact_kind TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  code TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  exports_json TEXT NOT NULL,
  limits_json TEXT NOT NULL,
  determinism_json TEXT NOT NULL,
  admission_json TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  registered_at TEXT NOT NULL,
  UNIQUE (name, version)
);
CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  attestation_json TEXT NOT NULL,
  quota_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (artifact_id) REFERENCES functions (id)
);
CREATE INDEX IF NOT EXISTS idx_functions_name ON functions (name, created_ms DESC);
CREATE INDEX IF NOT EXISTS idx_services_artifact ON services (artifact_id);
CREATE INDEX IF NOT EXISTS idx_services_status ON services (status);
-- B3 调用审计：函数一旦对外提供，追责问的是「谁在何时调了哪份 codeHash、带什么参数、
-- 拿到多少行」。没有这张表，"可审计"只覆盖任务链路，不覆盖函数调用。
-- 只存入参摘要不存入参原文：审计要证明「同一入参可复算」，不需要留存调用方数据。
CREATE TABLE IF NOT EXISTS invocations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  service_name TEXT NOT NULL,
  version TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  params_digest TEXT NOT NULL,
  ok INTEGER NOT NULL,
  rows_count INTEGER,
  error_code TEXT,
  elapsed_ms INTEGER NOT NULL,
  called_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invocations_service ON invocations (service_name, called_at DESC);
CREATE INDEX IF NOT EXISTS idx_invocations_task ON invocations (task_id);
`;

export interface RegisteredFunction extends FunctionArtifact {
  summary: string;
  manifest: FunctionManifest;
  registeredAt: string;
}

export interface RegisterInput {
  code: string;
  manifest: FunctionManifest;
}

export type RegisterOutcome =
  | { ok: true; fn: RegisteredFunction }
  | { ok: false; reason: string; admission?: AdmissionResult };

/** 单例挂在 globalThis：dev 热重载会重复求值模块，避免反复打开同一文件。 */
type Holder = { db: Database.Database | null; broken: boolean };
const holder: Holder = ((globalThis as unknown as { __registryDb?: Holder }).__registryDb ??= {
  db: null,
  broken: false,
});

const log = (...args: unknown[]) => console.log('[注册表]', ...args);

function getDb(): Database.Database | null {
  if (holder.db) return holder.db;
  if (holder.broken) return null;
  try {
    const override = process.env[ENV_KEYS.registryDbPath];
    const file = override ? path.resolve(override) : path.join(resolveRepoRoot(), REGISTRY_RELATIVE_PATH);
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec(SCHEMA);
    holder.db = db;
    log(`已就绪：${file}`);
    return db;
  } catch (err) {
    holder.broken = true;
    log(`打开失败：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

interface RawFunctionRow {
  id: string;
  name: string;
  version: string;
  spec_id: string;
  summary: string;
  artifact_kind: string;
  code_hash: string;
  code: string;
  manifest_json: string;
  exports_json: string;
  limits_json: string;
  determinism_json: string;
  admission_json: string;
  registered_at: string;
}

function toFunction(r: RawFunctionRow): RegisteredFunction {
  return {
    id: r.id,
    specId: r.spec_id,
    name: r.name,
    version: r.version,
    summary: r.summary,
    artifactKind: r.artifact_kind as FunctionArtifact['artifactKind'],
    codeHash: r.code_hash,
    code: r.code,
    exports: JSON.parse(r.exports_json) as FunctionArtifact['exports'],
    limits: JSON.parse(r.limits_json) as FunctionArtifact['limits'],
    determinism: JSON.parse(r.determinism_json) as FunctionArtifact['determinism'],
    admission: JSON.parse(r.admission_json) as AdmissionResult,
    manifest: JSON.parse(r.manifest_json) as FunctionManifest,
    registeredAt: r.registered_at,
  };
}

/** 注册一份制品。准入不通过则不落库——但把完整检查清单返回给生成侧，
 *  让它能按条目修正，而不是只收到一句「不通过」。 */
export function registerFunction(input: RegisterInput): RegisterOutcome {
  const db = getDb();
  if (!db) return { ok: false, reason: '注册表不可用' };

  const admission = admitFunction({ code: input.code, manifest: input.manifest });
  if (!admission.passed) {
    const failed = admission.checks.filter((c) => !c.passed).map((c) => `${c.id}: ${c.detail}`);
    return { ok: false, reason: `准入未通过（${failed.join('；')}）`, admission };
  }

  const { manifest } = input;
  const id = randomUUID();
  const now = Date.now();
  const artifact: FunctionArtifact = {
    id,
    specId: manifest.specId,
    name: manifest.name,
    version: manifest.version,
    // 如实标注：当前载荷是跑在 QuickJS-WASM 宿主里的 JS，不是编译产物。
    artifactKind: 'quickjs-wasm-payload',
    codeHash: hashArtifact(input.code),
    code: input.code,
    exports: { name: 'default', outputShape: manifest.outputShape },
    limits: manifest.limits,
    determinism: deriveDeterminism(input.code),
    admission,
  };

  try {
    db.prepare(
      `INSERT INTO functions (id, name, version, spec_id, summary, artifact_kind, code_hash, code,
         manifest_json, exports_json, limits_json, determinism_json, admission_json, created_ms, registered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      artifact.id,
      artifact.name,
      artifact.version,
      artifact.specId,
      manifest.summary,
      artifact.artifactKind,
      artifact.codeHash,
      artifact.code,
      JSON.stringify(manifest),
      JSON.stringify(artifact.exports),
      JSON.stringify(artifact.limits),
      JSON.stringify(artifact.determinism),
      JSON.stringify(artifact.admission),
      now,
      new Date(now).toISOString(),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 同名同版本冲突时不覆盖：静默替换会让已上线的服务悄悄换掉实现。
    if (msg.includes('UNIQUE')) {
      const existing = findByNameVersion(manifest.name, manifest.version);
      return {
        ok: false,
        reason: existing
          ? `${manifest.name}@${manifest.version} 已存在（id=${existing.id}），如需换实现请升版本号`
          : '同名同版本已存在',
        admission,
      };
    }
    return { ok: false, reason: `写入失败：${msg}`, admission };
  }

  const fn = getFunction(id);
  return fn ? { ok: true, fn } : { ok: false, reason: '写入后读取失败', admission };
}

export function getFunction(id: string): RegisteredFunction | null {
  const db = getDb();
  if (!db) return null;
  try {
    const r = db.prepare('SELECT * FROM functions WHERE id = ?').get(id) as RawFunctionRow | undefined;
    return r ? toFunction(r) : null;
  } catch (err) {
    log(`读取失败（${id}）：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export function findByNameVersion(name: string, version: string): RegisteredFunction | null {
  const db = getDb();
  if (!db) return null;
  try {
    const r = db.prepare('SELECT * FROM functions WHERE name = ? AND version = ?').get(name, version) as RawFunctionRow | undefined;
    return r ? toFunction(r) : null;
  } catch {
    return null;
  }
}

/** 同名的下一个补丁版本。
 *
 *  版本为什么由注册表分配、而不是由生成侧指定：生成侧看不到注册表里同名已有几个版本，
 *  让它填版本等于让它决定「这次是不是覆盖上次」——那是替换已上线实现的权力，
 *  不该随一次生成发出去。同名的语义是「同一个能力又修了一次」，因此只递增末位，
 *  主次版本留给将来的破坏性变更与新能力。
 *  注册表不可用时返回 1.0.0：此时 registerFunction 也会失败，这里给什么都不会落库。 */
export function nextVersion(name: string): string {
  const db = getDb();
  if (!db) return '1.0.0';
  try {
    const rows = db.prepare('SELECT version FROM functions WHERE name = ?').all(name) as { version: string }[];
    if (rows.length === 0) return '1.0.0';
    const parse = (v: string): [number, number, number] => {
      const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
    };
    const max = rows
      .map((r) => parse(r.version))
      .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
      .pop() ?? [1, 0, 0];
    return `${max[0]}.${max[1]}.${max[2] + 1}`;
  } catch {
    return '1.0.0';
  }
}

export function listFunctions(limit = 50): RegisteredFunction[] {
  const db = getDb();
  if (!db) return [];
  try {
    const rows = db.prepare('SELECT * FROM functions ORDER BY created_ms DESC LIMIT ?').all(limit) as RawFunctionRow[];
    return rows.map(toFunction);
  } catch (err) {
    log(`列表读取失败：${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

export type ServiceOutcome =
  | { ok: true; service: ServiceInstance }
  | { ok: false; reason: string };

interface RawServiceRow {
  id: string;
  artifact_id: string;
  endpoint: string;
  status: string;
  attestation_json: string;
  quota_json: string;
  created_at: string;
}

function toService(r: RawServiceRow): ServiceInstance {
  return {
    id: r.id,
    artifactId: r.artifact_id,
    endpoint: r.endpoint,
    status: r.status as ServiceStatus,
    attestation: JSON.parse(r.attestation_json) as AttestationRef,
    quota: JSON.parse(r.quota_json) as Quota,
    createdAt: r.created_at,
  };
}

/** 把制品挂成服务。默认 draft：注册不等于上线，上线需要显式 promote，
 *  这样「制品已生成」与「已对外提供服务」在审计上是两个事件。 */
export function registerService(
  artifactId: string,
  options: { endpoint: string; attestation?: AttestationRef; quota?: Quota },
): ServiceOutcome {
  const db = getDb();
  if (!db) return { ok: false, reason: '注册表不可用' };
  if (!getFunction(artifactId)) return { ok: false, reason: '制品不存在，不能挂服务' };

  const service: ServiceInstance = {
    id: randomUUID(),
    artifactId,
    endpoint: options.endpoint,
    status: 'draft',
    attestation: options.attestation ?? { mode: 'none' },
    quota: options.quota ?? {
      requestsPerMinute: PIPELINE_LIMITS.defaultRequestsPerMinute,
      maxConcurrent: PIPELINE_LIMITS.defaultMaxConcurrent,
    },
    createdAt: new Date().toISOString(),
  };

  try {
    db.prepare(
      `INSERT INTO services (id, artifact_id, endpoint, status, attestation_json, quota_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      service.id,
      service.artifactId,
      service.endpoint,
      service.status,
      JSON.stringify(service.attestation),
      JSON.stringify(service.quota),
      service.createdAt,
    );
    return { ok: true, service };
  } catch (err) {
    return { ok: false, reason: `写入失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export function listServices(limit = 50): ServiceInstance[] {
  const db = getDb();
  if (!db) return [];
  try {
    const rows = db.prepare('SELECT * FROM services ORDER BY created_at DESC LIMIT ?').all(limit) as RawServiceRow[];
    return rows.map(toService);
  } catch {
    return [];
  }
}

export function setServiceStatus(id: string, status: ServiceStatus): boolean {
  const db = getDb();
  if (!db) return false;
  try {
    const info = db.prepare('UPDATE services SET status = ? WHERE id = ?').run(status, id);
    return info.changes > 0;
  } catch {
    return false;
  }
}

/** 仅供测试与运维：关闭连接（避免测试进程挂着 WAL 文件不释放）。 */
export function closeRegistry(): void {
  if (holder.db) {
    holder.db.close();
    holder.db = null;
  }
}

/** 把某个版本的服务置为上线。注册制品（registerFunction）与对外提供服务是两件事：
 *  前者是「代码能跑」，后者是「承诺这个实现对外负责」，中间的 promote 是可审计的决策点。 */
export function promoteService(name: string, version: string): ServiceOutcome {
  const db = getDb();
  if (!db) return { ok: false, reason: '注册表不可用' };
  try {
    const fn = findByNameVersion(name, version);
    if (!fn) return { ok: false, reason: `${name}@${version} 尚未注册` };
    const row = db.prepare('SELECT * FROM services WHERE artifact_id = ?').get(fn.id) as RawServiceRow | undefined;
    if (!row) return { ok: false, reason: `${name}@${version} 未挂服务，无法上线` };
    const info = db.prepare("UPDATE services SET status = 'active' WHERE id = ?").run(row.id);
    if (info.changes === 0) return { ok: false, reason: '状态更新未生效' };
    return { ok: true, service: toService({ ...row, status: 'active' }) };
  } catch (err) {
    return { ok: false, reason: `写入失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

export type CallableLookup =
  | { ok: true; fn: RegisteredFunction; service: ServiceInstance }
  | { ok: false; code: 'FUNCTION_NOT_FOUND' | 'FUNCTION_NOT_LIVE'; reason: string };

/** 按「函数名（+可选版本）」解析出可执行制品。
 *  只有 active 的服务可被调用：draft 意味着实现还没被承诺，调用方拿到的结果无法归责。 */
export function resolveCallable(name: string, version?: string): CallableLookup {
  const db = getDb();
  if (!db) return { ok: false, code: 'FUNCTION_NOT_FOUND', reason: '注册表不可用' };
  try {
    const sql = version
      ? `SELECT s.id AS sid, s.artifact_id AS sa, s.endpoint AS se, s.status AS ss,
                s.attestation_json AS sat, s.quota_json AS sq, s.created_at AS sca, f.*
         FROM services s JOIN functions f ON f.id = s.artifact_id
         WHERE f.name = ? AND f.version = ?`
      : `SELECT s.id AS sid, s.artifact_id AS sa, s.endpoint AS se, s.status AS ss,
                s.attestation_json AS sat, s.quota_json AS sq, s.created_at AS sca, f.*
         FROM services s JOIN functions f ON f.id = s.artifact_id
         WHERE f.name = ?`;
    // 同函数可能有多版本在线，取最新注册的那条；调用方不指定版本即「用当前最新」。
    const rows = db.prepare(`${sql} ORDER BY f.created_ms DESC`).all(...(version ? [name, version] : [name])) as
      | (RawFunctionRow & { sid: string; sa: string; se: string; ss: string; sat: string; sq: string; sca: string })[]
      | [];
    if (rows.length === 0) {
      return { ok: false, code: 'FUNCTION_NOT_FOUND', reason: `函数 ${name}${version ? `@${version}` : ''} 未注册或未挂服务` };
    }
    const active = rows.find((r) => r.ss === 'active') ?? null;
    const picked = active ?? rows[0];
    if (!active) {
      return {
        ok: false,
        code: 'FUNCTION_NOT_LIVE',
        reason: `函数 ${picked.name}@${picked.version} 已注册但未上线（status=${picked.ss}）`,
      };
    }
    return {
      ok: true,
      fn: toFunction(picked),
      service: toService({
        id: picked.sid,
        artifact_id: picked.sa,
        endpoint: picked.se,
        status: picked.ss,
        attestation_json: picked.sat,
        quota_json: picked.sq,
        created_at: picked.sca,
      }),
    };
  } catch (err) {
    log(`解析可调用函数失败（${name}）：${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, code: 'FUNCTION_NOT_FOUND', reason: '注册表读取失败' };
  }
}

export interface InvocationRecord {
  taskId: string;
  serviceId: string;
  serviceName: string;
  version: string;
  codeHash: string;
  paramsDigest: string;
  ok: boolean;
  rowsCount?: number;
  errorCode?: string;
  elapsedMs: number;
}

/** 落一条调用审计。失败只记日志不抛：审计写不进去不该让一次已经成功的调用变成失败。 */
export function recordInvocation(rec: InvocationRecord): void {
  const db = getDb();
  if (!db) return;
  try {
    db.prepare(
      `INSERT INTO invocations (id, task_id, service_id, service_name, version, code_hash,
         params_digest, ok, rows_count, error_code, elapsed_ms, called_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      rec.taskId,
      rec.serviceId,
      rec.serviceName,
      rec.version,
      rec.codeHash,
      rec.paramsDigest,
      rec.ok ? 1 : 0,
      rec.rowsCount ?? null,
      rec.errorCode ?? null,
      rec.elapsedMs,
      new Date().toISOString(),
    );
  } catch (err) {
    log(`调用审计写入失败（${rec.serviceName}）：${err instanceof Error ? err.message : String(err)}`);
  }
}

export function listInvocations(name?: string, limit = 20): Record<string, unknown>[] {
  const db = getDb();
  if (!db) return [];
  try {
    const rows = name
      ? db.prepare('SELECT * FROM invocations WHERE service_name = ? ORDER BY called_at DESC LIMIT ?').all(name, limit)
      : db.prepare('SELECT * FROM invocations ORDER BY called_at DESC LIMIT ?').all(limit);
    return rows as Record<string, unknown>[];
  } catch {
    return [];
  }
}
