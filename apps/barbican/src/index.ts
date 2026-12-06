/** 瓮城常驻 worker（域 3 · 可信执行）：监听 tmp/inbound → 沙箱执行 → 结果落盘 → 清理任务文件。
 *  范围：FR-301~304 + FR-306 结果通路；出口审计与脱敏（FR-305）已落地，见 sanitize.ts。
 *  任务文件由域 2 经 renameSync 原子摆渡而来（FR-204），'add' 事件即完整文件；
 *  城门校验失败的 .reject 凭证同落 inbound，本进程翻译成 domain:'gate' 的 error outcome（FR-404）。 */
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import chokidar from 'chokidar';
import {
  CALL_SUFFIX,
  DIRS,
  ENV_KEYS,
  ERROR_CODES,
  LIMITS,
  PIPELINE_LIMITS,
  REGISTER_SUFFIX,
  TASK_SUFFIX,
  formatIssues,
  resultFileName,
  errorFileName,
  rejectFileName,
  validateOutput,
  validateParams,
  parseTaskEnvelope,
  parseRegisterEnvelope,
  type CallEnvelope,
  type DbRow,
  type ErrorCode,
  type FunctionManifest,
  type GateReject,
  type TaskEnvelope,
  type TaskFailure,
  type TaskOutcome,
} from '@barbican/shared';
import { resolveRepoRoot } from '@barbican/shared/node';
import { createDbBridge } from './db.js';
import { createSandboxRunner } from './sandbox.js';
import { sanitizeRows, sanitizeText } from './sanitize.js';
import { applyPrivacy, loadSalt } from './privacy.js';
import {
  nextVersion,
  promoteService,
  recordInvocation,
  registerFunction,
  registerService,
  resolveCallable,
} from './registry.js';

const log = (...args: unknown[]) => console.log('[瓮城]', ...args);

/** 投递物本身不可用（信封格式/函数未注册/未上线）：与沙箱执行失败区分开，
 *  这类错误发生在执行之前，错误码要原样透出给调用方，不能被归成 UNKNOWN。 */
class DeliveryError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** FR-304 出口兜底：脱敏后、落盘前的最终结果集校验。
 *  db.query 内的单次限制保护宿主内存；此处为唯一出口，防多次 query 拼接绕过总量上限。 */
class OutputLimitError extends Error {
  constructor(
    readonly code: typeof ERROR_CODES.RESULT_SET_LIMIT | typeof ERROR_CODES.OUTPUT_SIZE_LIMIT,
    message: string,
  ) {
    super(message);
  }
}

function enforceOutputLimits(rows: DbRow[]): void {
  if (rows.length > LIMITS.maxResultRows) {
    throw new OutputLimitError(ERROR_CODES.RESULT_SET_LIMIT, `结果集超过 ${LIMITS.maxResultRows} 行`);
  }
  // 体积必须在脱敏后测量：token 替换会改变字节数，出口量以真正落盘内容为准。
  if (Buffer.byteLength(JSON.stringify(rows), 'utf8') > LIMITS.maxResultBytes) {
    throw new OutputLimitError(ERROR_CODES.OUTPUT_SIZE_LIMIT, '出口数据超限');
  }
}

/** 稳定序列化：入参摘要必须与键序无关，否则同样的调用会算出不同 digest，审计失去比对意义。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(',')}}`;
}

const paramsDigestOf = (params: unknown): string => createHash('sha256').update(canonicalJson(params ?? {})).digest('hex');

/** 调用信封解析：签名字段之外的每个字段都要校验，否则「签名有效」会被误解为「内容是可信形态」。 */
function parseCallEnvelope(raw: string): CallEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('调用信封不是合法 JSON');
  }
  const obj = parsed as Partial<CallEnvelope> | null;
  if (!obj || typeof obj !== 'object' || obj.kind !== 'call') throw new Error('调用信封缺少 kind=call');
  if (typeof obj.service !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/i.test(obj.service)) {
    throw new Error('service 名称不合法');
  }
  if (obj.version !== undefined && (typeof obj.version !== 'string' || !/^\d+\.\d+\.\d+/.test(obj.version))) {
    throw new Error('version 不合法');
  }
  if (obj.params !== undefined && (typeof obj.params !== 'object' || obj.params === null || Array.isArray(obj.params))) {
    throw new Error('params 必须是对象');
  }
  const size = Buffer.byteLength(canonicalJson(obj.params ?? {}), 'utf8');
  if (size > LIMITS.maxCallParamsBytes) {
    throw new Error(`入参超过 ${LIMITS.maxCallParamsBytes} 字节上限`);
  }
  return obj as CallEnvelope;
}

async function main(): Promise<void> {
  const repoRoot = resolveRepoRoot();
  const outboundDir = path.join(repoRoot, DIRS.outbound);
  const inboundDir = path.join(repoRoot, DIRS.inbound);
  const resultsDir = path.join(repoRoot, DIRS.results);
  // FR-201 / FR-306：确保摆渡通道与结果目录存在（barbican 独立运行时不依赖 gate 先启动）。
  for (const dir of [outboundDir, inboundDir, resultsDir]) mkdirSync(dir, { recursive: true });

  // FR-302：数据库路径经环境变量注入（相对路径按仓库根解析）；默认仓库根 demo.db（PRD 6.1 预置，pnpm seed-demo 生成）。
  const dbPath = path.resolve(repoRoot, process.env[ENV_KEYS.barbicanDbPath] ?? 'demo.db');
  if (!existsSync(dbPath)) {
    console.error(`[瓮城] 数据库不存在: ${dbPath}`);
    console.error(`[瓮城] 请先运行: pnpm seed-demo（或设置 ${ENV_KEYS.barbicanDbPath} 指向既有库）`);
    process.exit(1);
  }
  const db = createDbBridge(dbPath);
  log(`数据库就绪（只读）: ${dbPath}`);

  // FR-307：假名盐进程级加载一次；未配置时随机生成（重启即换盐，假名不可跨会话关联）。
  const saltPath = process.env[ENV_KEYS.pseudonymSaltPath];
  const salt = loadSalt(saltPath ? path.resolve(repoRoot, saltPath) : undefined);
  log(saltPath ? `假名化盐已加载: ${saltPath}` : '假名化盐：进程内随机（重启失效）');

  const runner = await createSandboxRunner(db);
  await runner.warmUp(); // PRD 6.1 预热：提前完成 WASM/context 冷启动
  log('沙箱预热完成（Wasm 进程级复用 · 每任务新建 context）');

  /** 唯一结果落盘点（FR-306）：成功 .json / 失败 .error，供域 1 结果端点读取。 */
  const writeOutcome = (taskId: string, outcome: TaskOutcome): string => {
    const outName = outcome.ok ? resultFileName(taskId) : errorFileName(taskId);
    writeFileSync(path.join(resultsDir, outName), JSON.stringify(outcome, null, 2), 'utf8');
    return outName;
  };

  const processTask = async (taskPath: string): Promise<void> => {
    const base = path.basename(taskPath);
    // 两种投递物共用同一条通道与同一套验签：.task.ts 是一次性分析代码，.call.json 是
    // 带参调用已注册函数。区别只在域 3 的解析方式，校验规则一字不改。
    // .register.json 不在此处理——注册是一次写操作，不进沙箱，见 processRegister。
    const isCall = base.endsWith(CALL_SUFFIX);
    if (!isCall && !base.endsWith(TASK_SUFFIX)) return;
    const taskId = base.slice(0, isCall ? -CALL_SUFFIX.length : -TASK_SUFFIX.length);

    log(`捕获${isCall ? '调用' : '任务'} ${taskId}，沙箱执行中…`);
    const t0 = Date.now();
    let outcome: TaskOutcome;
    /** B3 审计上下文：仅调用路径有，执行结束后无论成败都落一条 invocations。 */
    let audit: { serviceId: string; serviceName: string; version: string; codeHash: string; digest: string } | null = null;
    /** 调用路径的制品契约：入参校验与结果校验共用同一份 manifest。 */
    let manifest: FunctionManifest | null = null;
    /** 一次性分析的规格伴随信息（随代码同一份签名投递）：有 outputSchema 才能做契约校验。 */
    let taskEnvelope: TaskEnvelope | null = null;
    try {
      const raw = readFileSync(taskPath, 'utf8');
      let code = raw;
      let params: Record<string, unknown> = {};
      if (isCall) {
        const envelope = parseCallEnvelope(raw);
        const lookup = resolveCallable(envelope.service, envelope.version);
        if (!lookup.ok) throw new DeliveryError(lookup.code, lookup.reason);
        // 实现由注册表提供：调用方只指定名字与参数，既拿不到也无法替换代码。
        code = lookup.fn.code;
        params = envelope.params ?? {};
        manifest = lookup.fn.manifest;
        audit = {
          serviceId: lookup.service.id,
          serviceName: lookup.fn.name,
          version: lookup.fn.version,
          codeHash: lookup.fn.codeHash,
          digest: paramsDigestOf(params),
        };
        // FR-607 参数校验：发生在进沙箱之前。不合契约的调用不该消耗一次执行，
        // 更不该让函数自己在代码里做类型兜底——那会把契约错误伪装成业务结果。
        const paramCheck = validateParams(manifest.inputs, params);
        if (!paramCheck.ok) {
          throw new DeliveryError(ERROR_CODES.PARAM_INVALID, `入参不符合契约：${formatIssues(paramCheck.issues)}`);
        }
      } else {
        // 信封解析失败即按纯代码执行：老格式、手工投递、调试脚本都走这条路。
        // 此时 taskEnvelope 为空，契约校验如实跳过（不是「通过」）。
        const parsedTask = parseTaskEnvelope(raw);
        if (parsedTask.ok) {
          code = parsedTask.envelope.code;
          taskEnvelope = parsedTask.envelope;
        }
      }
      const result = await runner.runTask(code, params);
      if (!result.ok) {
        outcome = { taskId, ok: false, code: result.code, message: sanitizeText(result.message), domain: 'barbican' };
      } else {
        // FR-603 结果校验：列名与类型必须与 outputSchema 一致。
        // 校验原始行（脱敏前）——假名化会把数字/id 变成字符串，之后的类型比对没有意义。
        // 两个来源都要看：注册制品的清单在 manifest，一次性分析的清单随投递信封进来。
        // 只看 manifest 的话，一次性分析的契约校验会永远被跳过，而那个岗位恰恰是人改规格的地方。
        const contract = manifest
          ? { schema: manifest.outputSchema, shape: manifest.outputShape }
          : taskEnvelope?.outputSchema
            ? { schema: taskEnvelope.outputSchema, shape: taskEnvelope.outputShape }
            : null;
        if (contract) {
          const outCheck = validateOutput(contract.schema, result.rows, contract.shape);
          if (!outCheck.ok) {
            throw new DeliveryError(ERROR_CODES.OUTPUT_CONTRACT_VIOLATION, `结果不符合契约：${formatIssues(outCheck.issues)}`);
          }
          if (!outCheck.columnsVerified) {
            log(`任务 ${taskId} 返回空结果，列名无法核对（跳过，非通过）`);
          }
        }
        // 出口链顺序：正则脱敏（FR-305）→ 不可逆假名化 + k-匿名（FR-307）→ 总量校验（FR-304）。
        // 假名化在脱敏后：先抹去手机号/身份证原文，避免敏感原值进入 HMAC 输入。
        // A1：columnOrigins 来自宿主侧 stmt.columns()，用于还原 alias 后的原始列名；
        // sensitiveValues 兜住 guest 在 JS 层把敏感列改名后的结果列。
        const sanitized = sanitizeRows(result.rows);
        const privacy = applyPrivacy(sanitized, {
          salt,
          columnOrigins: result.columnOrigins,
          sensitiveValues: new Set(result.sensitiveValues),
        });
        if (privacy.pseudonymizedColumns > 0 || privacy.suppressedRows > 0) {
          log(`不可逆处理：假名化 ${privacy.pseudonymizedColumns} 列，k-匿名抑制 ${privacy.suppressedRows} 行`);
        }
        enforceOutputLimits(privacy.rows);
        outcome = {
          taskId,
          ok: true,
          rows: privacy.rows,
          // 调用方可当场核对「跑的是哪份代码」，并拿到「这些数字不能用来做什么」。
          // 契约文本来自已经过准入的注册表，仍过一遍脱敏：规格是人写的，不保证不含号码。
          ...(manifest && audit
            ? { codeHash: audit.codeHash, caveats: manifest.caveats.map(sanitizeText) }
            : {}),
        };
      }
    } catch (err) {
      // 单任务失败对主进程零影响（PRD 非功能需求）；兜住文件读写与出口限额异常。
      const code: ErrorCode =
        err instanceof DeliveryError ? err.code : err instanceof OutputLimitError ? err.code : ERROR_CODES.UNKNOWN;
      outcome = {
        taskId,
        ok: false,
        code,
        message: sanitizeText(err instanceof Error ? err.message : String(err)),
        domain: 'barbican',
      };
    }

    // B3：调用留痕。放在落盘之后、日志之前——审计写不进去不能让已成功的调用变失败，
    // 但成功与失败都要留一条，否则「失败调用」会从审计里消失。
    if (audit) {
      recordInvocation({
        taskId,
        serviceId: audit.serviceId,
        serviceName: audit.serviceName,
        version: audit.version,
        codeHash: audit.codeHash,
        paramsDigest: audit.digest,
        ok: outcome.ok,
        rowsCount: outcome.ok ? outcome.rows.length : undefined,
        errorCode: outcome.ok ? undefined : outcome.code,
        elapsedMs: Date.now() - t0,
      });
    }

    // FR-306：结果落盘（FR-305 脱敏已在 outcome 构造处接入）；随后删除任务文件（外网副本已由 gate renameSync 销毁）。
    const outName = writeOutcome(taskId, outcome);
    try {
      unlinkSync(taskPath);
    } catch {
      log(`警告: 任务文件已不存在或无法删除: ${base}`);
    }

    const elapsed = Date.now() - t0;
    if (outcome.ok) {
      log(`任务 ${taskId} 完成（${elapsed}ms · ${outcome.rows.length} 行）→ tmp/results/${outName}`);
    } else {
      log(`任务 ${taskId} 失败（${elapsed}ms · ${outcome.code}: ${outcome.message}）→ tmp/results/${outName}`);
    }
  };

  /** 注册通道（B 路径）：.register.json 不进沙箱、不产生数据出口——它是一次写操作，
   *  把制品登记进注册表并挂上服务。三条不可省：版本由注册表按同名额分配（调用方无权
   *  决定覆盖）；limits 一律用平台预算覆盖（信封里根本没有这个字段，写了也不作数）；
   *  注册完立即 promote——draft 状态的函数 /api/fn 解析不到，注册就成了摆设。 */
  const processRegister = (registerPath: string): void => {
    const base = path.basename(registerPath);
    const taskId = base.slice(0, -REGISTER_SUFFIX.length);
    let outcome: TaskOutcome;
    const t0 = Date.now();
    try {
      const parsed = parseRegisterEnvelope(readFileSync(registerPath, 'utf8'));
      if (!parsed.ok) throw new DeliveryError(ERROR_CODES.REGISTER_PAYLOAD_INVALID, parsed.reason);
      const { specId, code, manifest: declared } = parsed.envelope;

      const manifest: FunctionManifest = {
        name: declared.name,
        version: nextVersion(declared.name),
        summary: declared.summary,
        specId,
        inputs: declared.inputs,
        outputSchema: declared.outputSchema,
        outputShape: declared.outputShape ?? 'array',
        limits: {
          maxMemoryBytes: PIPELINE_LIMITS.maxMemoryBytes,
          maxExecMs: PIPELINE_LIMITS.maxExecMs,
          maxResultRows: PIPELINE_LIMITS.maxResultRows,
        },
        // 规格是人写的，不保证不含号码：与调用路径的 caveats 出口同样过一遍脱敏。
        caveats: declared.caveats.map(sanitizeText),
      };

      const reg = registerFunction({ code, manifest });
      if (!reg.ok) {
        // 准入清单随原因一并带回：生成侧能按条目修正，而不是收到一句「不通过」。
        throw new DeliveryError(ERROR_CODES.REGISTER_REJECTED, reg.reason);
      }
      const svc = registerService(reg.fn.id, { endpoint: `/api/fn/${manifest.name}` });
      if (!svc.ok) throw new DeliveryError(ERROR_CODES.REGISTER_REJECTED, svc.reason);
      const promoted = promoteService(manifest.name, manifest.version);

      outcome = {
        taskId,
        ok: true,
        rows: [],
        registered: {
          name: manifest.name,
          version: manifest.version,
          codeHash: reg.fn.codeHash,
          specId,
          serviceStatus: promoted.ok ? promoted.service.status : svc.service.status,
        },
        caveats: manifest.caveats,
      };
    } catch (err) {
      const code: ErrorCode = err instanceof DeliveryError ? err.code : ERROR_CODES.UNKNOWN;
      outcome = {
        taskId,
        ok: false,
        code,
        message: sanitizeText(err instanceof Error ? err.message : String(err)),
        domain: 'barbican',
      };
    }

    const outName = writeOutcome(taskId, outcome);
    try {
      unlinkSync(registerPath);
    } catch {
      log(`警告: 注册文件已不存在或无法删除: ${base}`);
    }

    if (outcome.ok && outcome.registered) {
      const r = outcome.registered;
      log(`注册完成 ${r.name}@${r.version}（service=${r.serviceStatus} · ${Date.now() - t0}ms）→ tmp/results/${outName}`);
    } else {
      log(`注册失败（${outcome.ok ? '?' : outcome.code}: ${outcome.ok ? '' : outcome.message}）→ tmp/results/${outName}`);
    }
  };

  /** 城门拦截凭证（FR-404）：不执行沙箱，直接翻译为 domain:'gate' 的 error outcome。 */
  const processReject = (rejectPath: string): void => {
    const base = path.basename(rejectPath);
    const taskId = base.slice(0, -'.reject'.length);
    let reject: Partial<GateReject> = {};
    try {
      reject = JSON.parse(readFileSync(rejectPath, 'utf8')) as Partial<GateReject>;
    } catch {
      log(`警告: 城门拦截凭证损坏: ${base}`);
    }
    const outcome: TaskFailure = {
      taskId,
      ok: false,
      code: reject.code ?? ERROR_CODES.UNKNOWN,
      message: sanitizeText(reject.reason ?? '城门校验拦截'),
      domain: 'gate',
    };
    const outName = writeOutcome(taskId, outcome);
    try {
      unlinkSync(rejectPath);
    } catch {
      log(`警告: 拦截凭证已不存在或无法删除: ${base}`);
    }
    log(`任务 ${taskId} 被城门拦截（${outcome.code}: ${outcome.message}）→ tmp/results/${outName}`);
  };

  // 任务串行处理：better-sqlite3 同步 + db 桥错误记录为单槽位，并发会互相污染；
  // 演示节奏亦为单文件逐个摆渡。
  let chain: Promise<void> = Promise.resolve();
  const watcher = chokidar.watch(inboundDir, { ignoreInitial: true, depth: 0 });
  watcher.on('add', (file) => {
    const base = path.basename(file);
    if (base.endsWith(TASK_SUFFIX) || base.endsWith(CALL_SUFFIX)) {
      chain = chain.then(() => processTask(file)).catch((err) => log('任务处理异常:', err));
    } else if (base.endsWith(REGISTER_SUFFIX)) {
      chain = chain.then(() => processRegister(file)).catch((err) => log('注册处理异常:', err));
    } else if (base.endsWith('.reject')) {
      chain = chain.then(() => processReject(file)).catch((err) => log('任务处理异常:', err));
    }
  });
  log(`监听 inbound 任务/调用/注册/拦截凭证: ${inboundDir}`);

  const shutdown = () => {
    void watcher.close().then(() => {
      db.close();
      log('已退出');
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[瓮城] 启动失败:', err);
  process.exit(1);
});
