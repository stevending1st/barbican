/** 数字签名与投递（FR-105）：审查通过后以 Ed25519 私钥签名并写入 tmp/outbound/。
 *  taskId = UUID v4；签名载荷 = 任务文件原始字节（不做编码/换行归一化，与文件字节同源）；
 *  私钥自 SCOUT_PRIVATE_KEY_PATH 加载（PKCS#8 PEM，不硬编码）；
 *  .sig = 64 字节签名的小写 hex（128 字符，承 M3 城门验签契约）。 */
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { DIRS, ENV_KEYS, taskFileName, sigFileName, type TaskId } from '@barbican/shared';
import { resolveRepoRoot } from '@barbican/shared/node';

export interface DeliveryResult {
  taskId: TaskId;
  taskPath: string;
  sigPath: string;
}

/** 原子落盘：先写同目录 .tmp 再 rename。投递区被城门实时 watch，非原子写会让城门读到
 *  空/截断内容——.task.ts 则签名对不上、.sig 则正则不通过，两者都会被 fail-closed 误杀。
 *  .tmp 后缀不匹配城门的 .task.ts 触发器，不会被当作投递物处理。 */
function writeAtomic(target: string, data: Buffer | string): void {
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, target);
}

function loadPrivateKey(): KeyObject {
  const rawKeyPath = process.env[ENV_KEYS.scoutPrivateKeyPath];
  if (!rawKeyPath) {
    throw new Error(`缺少环境变量 ${ENV_KEYS.scoutPrivateKeyPath}（指向斥候私钥 PKCS#8 PEM 文件）`);
  }
  // 相对路径按仓库根解析（pnpm --filter 会切换 cwd；与 resolveRepoRoot 设计一致）。
  const keyPath = path.resolve(resolveRepoRoot(), rawKeyPath);
  if (!existsSync(keyPath)) {
    throw new Error(`私钥文件不存在: ${keyPath}`);
  }
  try {
    return createPrivateKey(readFileSync(keyPath, 'utf8'));
  } catch (err) {
    throw new Error(`私钥不可读: ${keyPath}（${err instanceof Error ? err.message : String(err)}）`);
  }
}

export function signAndDeliver(code: string): DeliveryResult {
  const taskId = randomUUID(); // UUID v4（FR-105）
  const raw = Buffer.from(code, 'utf8'); // 文件字节与签名载荷同源，保证「原始字节」一致
  const sigHex = sign(null, raw, loadPrivateKey()).toString('hex');

  const outboundDir = path.join(resolveRepoRoot(), DIRS.outbound);
  mkdirSync(outboundDir, { recursive: true }); // scout 独立运行时确保投递区存在

  const taskPath = path.join(outboundDir, taskFileName(taskId));
  writeAtomic(taskPath, raw); // 原始字节直写，零归一化
  const sigPath = path.join(outboundDir, sigFileName(taskId));
  writeAtomic(sigPath, sigHex);
  return { taskId, taskPath, sigPath };
}
