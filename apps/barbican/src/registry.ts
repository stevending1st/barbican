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
