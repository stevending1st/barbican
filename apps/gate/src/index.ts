/** 城门常驻 worker（域 2 · 中立仲裁）：监听 tmp/outbound → 摆渡延迟 → 三重校验 → 单向摆渡。
 *  M3 范围：FR-201~205。任务文件由域 1 斥候（M4）写入，本进程只认 .task.ts + .sig 配对。
 *  摆渡单向不可逆：renameSync 移动 .task.ts 至 inbound，.sig 同步删除（FR-204）；
 *  任一校验失败即删除文件、绝不移摆（fail-closed），并写 .reject 凭证供域 3 回传前端（FR-404）。
 *  .sig 契约：64 字节 Ed25519 签名的小写 hex（128 字符），M3 验签 / M4 签名共同遵守。 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, unlinkSync, statSync } from 'node:fs';
import path from 'node:path';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import chokidar from 'chokidar';
import { CALL_SUFFIX, DIRS, ENV_KEYS, ERROR_CODES, LIMITS, REGISTER_SUFFIX, TASK_SUFFIX, sigFileName, rejectFileName, type ErrorCode } from '@barbican/shared';
import { resolveRepoRoot } from '@barbican/shared/node';

// ---- 彩色日志（FR-205）：拦截红 / 成功绿 / 过程黄；TTY 与 NO_COLOR 感知 ----
const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = {
  red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
};
/** [HH:mm:ss.SSS] 本地时间（演示可读性优先，以 PRD 格式行为准）。 */
const ts = (): string => {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};
const log = (color: (s: string) => string, msg: string, icon?: string): void => {
  console.log(color(`[${ts()}] [城门] ${icon ? `${icon} ` : ''}${msg}`));
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const removeIfExists = (p: string): void => {
  try {
    unlinkSync(p);
  } catch {
    /* 不存在或已删除 */
  }
};

/** 城门拦截回传（FR-404）：fail-closed 删除投递物后，写 .reject 凭证到 inbound，
 *  由域 3 翻译成 domain:'gate' 的 error outcome。凭证仅承载错误码与可读原因，不含数据行。
 *
 *  必须「先写临时文件再 rename」：inbound 是被瓮城 chokidar 监听的目录，直接 writeFileSync
 *  会让监听方在内容落盘前就收到 add 事件，读到空文件 → JSON 解析失败 → 真实错误码丢失，
 *  退化成 UNKNOWN「城门校验拦截」（实测偶发，1/3 请求命中）。rename 在目标目录内是原子操作，
 *  监听方看到文件时内容必然完整——与任务文件的摆渡语义保持一致。 */
const writeReject = (inboundDir: string, taskId: string, code: ErrorCode, reason: string): void => {
  const target = path.join(inboundDir, rejectFileName(taskId));
  const tmp = `${target}.tmp`; // 后缀不是 .reject，瓮城的 'add' 分支不会误处理
  writeFileSync(tmp, JSON.stringify({ taskId, code, reason }), 'utf8');
  renameSync(tmp, target);
  log(paint.red, reason, '🔴');
};

/** .sig 配对等待：M4 斥候可能先写 .task.ts 后写 .sig；等待超时仍缺席按签名校验失败处理（fail-closed）。
 *  超时值取 2000ms 而非 500ms：斥候与 Next 同进程，一次路由编译/GC 停顿就可能把「写 .task.ts」
 *  与「写 .sig」拉开数百毫秒，500ms 会把正常的投递误判为签名失败（实测在高负载编译期偶发）。
 *  该等待只影响失败路径的判定速度——签名就位时立即返回，happy path 无额外延迟。 */
const SIG_WAIT_MS = 2000;
/** 签名就位的判据是「内容完整」，不是「文件存在」：斥候若被 GC/编译停顿打断在一次写调用中间，
 *  existsSync 已为真而内容仍为空或截断，此时按存在即读取会把正常投递判成签名失败（实测偶发）。
 *  空/半截签名一律视为「尚未就位」，继续等到 deadline；超时仍不完整则 fail-closed。 */
const SIG_HEX_RE = /^[0-9a-f]{128}$/i;
const waitSig = async (sigPath: string, timeoutMs: number): Promise<string | null> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const text = readFileSync(sigPath, 'utf8').trim();
      if (SIG_HEX_RE.test(text)) return text;
    } catch {
      /* 尚未创建或瞬时不可读，继续等待 */
    }
    if (Date.now() >= deadline) return null;
    await delay(50);
  }
};

// 控制字符：\x00-\x1f 排除 \t\n\r（FR-203）。
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;

async function main(): Promise<void> {
  const repoRoot = resolveRepoRoot();
  const outboundDir = path.join(repoRoot, DIRS.outbound);
  const inboundDir = path.join(repoRoot, DIRS.inbound);
  // FR-201：启动自动创建 inbound；outbound 一并创建便于独立运行（超出 PRD，注明）。
  mkdirSync(outboundDir, { recursive: true });
  mkdirSync(inboundDir, { recursive: true });

  // FR-203 验签公钥：SPKI PEM，路径经环境变量注入（与斥候私钥同属一对密钥，FR-105）。
  const rawKeyPath = process.env[ENV_KEYS.gatePublicKeyPath];
  if (!rawKeyPath) {
    console.error(`[城门] 缺少环境变量 ${ENV_KEYS.gatePublicKeyPath}（指向城门公钥 SPKI PEM 文件）`);
    console.error('[城门] 可先运行: pnpm gen-keys（生成 keys/gate-public.pem）');
    process.exit(1);
  }
  // 相对路径按仓库根解析（pnpm --filter 会切换 cwd；与 resolveRepoRoot 设计一致）。
  const pubKeyPath = path.resolve(repoRoot, rawKeyPath);
  if (!existsSync(pubKeyPath)) {
    console.error(`[城门] 公钥文件不存在: ${pubKeyPath}`);
    process.exit(1);
  }
  const publicKey = (() => {
    try {
      return createPublicKey(readFileSync(pubKeyPath));
    } catch (err) {
      console.error(`[城门] 公钥不可读: ${pubKeyPath}`, err);
      process.exit(1);
    }
  })();

  const verifySignature = (raw: Buffer, sigHex: string | null): boolean => {
    if (sigHex === null || !SIG_HEX_RE.test(sigHex)) return false;
    try {
      return verify(null, raw, publicKey, Buffer.from(sigHex, 'hex'));
    } catch {
      return false;
    }
  };

  const processDelivery = async (taskPath: string): Promise<void> => {
    const base = path.basename(taskPath);
    // 触发条件只跟后缀有关，内容不做业务解读：城门不看这是代码、调用信封还是注册请求，
    // 体积/签名/编码三重校验对三者一致。.sig、.tmp 等其余文件一律忽略，避免重复处理。
    const suffix = base.endsWith(TASK_SUFFIX)
      ? TASK_SUFFIX
      : base.endsWith(CALL_SUFFIX)
        ? CALL_SUFFIX
        : base.endsWith(REGISTER_SUFFIX)
          ? REGISTER_SUFFIX
          : null;
    if (!suffix) return;
    const taskId = base.slice(0, -suffix.length);
    const sigPath = path.join(outboundDir, sigFileName(taskId));

    log(paint.yellow, `捕获投递物 ${base}`, '📦');

    // 等待 .sig 配对，随后模拟物理断连节奏（FR-202：延迟前后各一条日志）。
    const sig = await waitSig(sigPath, SIG_WAIT_MS);
    await delay(LIMITS.ferryDelayMs);
    log(paint.yellow, '物理连接已断开', '🔌');

    // FR-203 三重校验：体积 → 签名 → 内容；任一失败即删除文件、绝不移摆，并写 .reject 回传拦截事件。
    if (statSync(taskPath).size > LIMITS.maxTaskBytes) {
      removeIfExists(taskPath);
      removeIfExists(sigPath);
      writeReject(inboundDir, taskId, ERROR_CODES.GATE_SIZE_LIMIT, '拦截: 超出体积上限');
      return;
    }
    const raw = readFileSync(taskPath);
    if (!verifySignature(raw, sig)) {
      removeIfExists(taskPath);
      removeIfExists(sigPath);
      writeReject(inboundDir, taskId, ERROR_CODES.GATE_SIGNATURE_INVALID, '拦截: 签名校验失败');
      return;
    }
    const text = raw.toString('utf8');
    // 内容检查：非法 UTF-8（重编码不一致即含替换符，扩展项）或控制字符（PRD 原项）。
    const badUtf8 = Buffer.compare(Buffer.from(text, 'utf8'), raw) !== 0;
    if (badUtf8 || CONTROL_CHAR_RE.test(text)) {
      removeIfExists(taskPath);
      removeIfExists(sigPath);
      writeReject(
        inboundDir,
        taskId,
        badUtf8 ? ERROR_CODES.GATE_BAD_UTF8 : ERROR_CODES.GATE_CONTROL_CHAR,
        badUtf8 ? '拦截: 非法 UTF-8 内容' : '拦截: 含非法控制字符',
      );
      return;
    }

    // FR-204 单向摆渡：renameSync 移动（非复制），外网副本销毁；.sig 同步删除。
    renameSync(taskPath, path.join(inboundDir, base));
    removeIfExists(sigPath);
    log(paint.green, `摆渡完成 ${base} → tmp/inbound/`, '🟢');
  };

  log(paint.yellow, '城门就绪 —— 域 2（网闸模拟服务）');
  log(paint.yellow, `摆渡通道: ${DIRS.outbound} → ${DIRS.inbound}`);
  log(paint.yellow, `验签公钥: ${pubKeyPath}`);
  log(paint.yellow, `体积上限: ${LIMITS.maxTaskBytes} 字节 · 摆渡延迟: ${LIMITS.ferryDelayMs}ms`);

  // 串行处理队列：日志与摆渡顺序可控（与 barbican worker 同模式）。
  let chain: Promise<void> = Promise.resolve();
  const watcher = chokidar.watch(outboundDir, { ignoreInitial: true, depth: 0 });
  watcher.on('add', (file) => {
    chain = chain
      .then(() => processDelivery(file))
      .catch((err) => log(paint.red, `处理异常: ${err instanceof Error ? err.message : String(err)}`, '🔴'));
  });
  log(paint.yellow, `监听 outbound 投递: ${outboundDir}`);

  const shutdown = () => {
    void watcher.close().then(() => {
      log(paint.yellow, '已退出');
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[城门] 启动失败:', err);
  process.exit(1);
});
