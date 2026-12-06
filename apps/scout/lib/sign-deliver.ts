/** 数字签名与投递（FR-105）：审查通过后以 Ed25519 私钥签名并写入 tmp/outbound/。
 *  taskId = UUID v4；签名载荷 = 投递文件原始字节（不做编码/换行归一化，与文件字节同源）；
 *  私钥自 SCOUT_PRIVATE_KEY_PATH 加载（PKCS#8 PEM，不硬编码）；
 *  .sig = 64 字节签名的小写 hex（128 字符，承 M3 城门验签契约）。
 *  三种投递物共用本通道：.task.ts（一次性代码）、.call.json（带参调用已注册函数）
 *  与 .register.json（注册制品请求）。信封整份被签名，因此注册请求里的代码、清单、
 *  函数名都在验签范围内，途中改任何一处即验签失败。 */
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import {
  DIRS,
  ENV_KEYS,
  callFileName,
  registerFileName,
  taskFileName,
  sigFileName,
  type CallEnvelope,
  type ExportSignature,
  type RegisterEnvelope,
  type SchemaField,
  type TaskEnvelope,
  type TaskId,
} from '@barbican/shared';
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

/** 通用投递：内容原文签名后落盘，调用方只决定文件名。
 *  taskId 由本函数生成并返回，文件名与签名对同一次投递必然一致。 */
function deliver(makeName: (taskId: TaskId) => string, content: string): DeliveryResult {
  const taskId = randomUUID(); // UUID v4（FR-105）
  const raw = Buffer.from(content, 'utf8'); // 文件字节与签名载荷同源，保证「原始字节」一致
  const sigHex = sign(null, raw, loadPrivateKey()).toString('hex');

  const outboundDir = path.join(resolveRepoRoot(), DIRS.outbound);
  mkdirSync(outboundDir, { recursive: true }); // scout 独立运行时确保投递区存在

  const taskPath = path.join(outboundDir, makeName(taskId));
  writeAtomic(taskPath, raw); // 原始字节直写，零归一化
  const sigPath = path.join(outboundDir, sigFileName(taskId));
  writeAtomic(sigPath, sigHex);
  return { taskId, taskPath, sigPath };
}

/** 一次性分析的规格伴随信息：随代码一起签名投递，供域 3 做执行期契约校验。
 *  不传则投纯代码（人手工编辑的重跑、调试投递）——那类投递没有与代码同源的规格，
 *  硬编一份出来只会让契约校验去核对一个没人承诺过的清单。 */
export interface TaskSpecInput {
  specId?: string;
  outputSchema?: SchemaField[];
  outputShape?: ExportSignature['outputShape'];
}

export function signAndDeliver(code: string, spec?: TaskSpecInput): DeliveryResult {
  // 有列清单时才装信封：清单与代码在同一份被签名的投递物里，途中改不了其中一半。
  // 这一步是 FR-603「执行期契约校验」的前提——只投代码的话，域 3 无从比对，只能跳过。
  if (!spec?.outputSchema?.length) return deliver(taskFileName, code);
  const envelope: TaskEnvelope = {
    kind: 'task',
    code,
    ...(spec.specId ? { specId: spec.specId } : {}),
    outputSchema: spec.outputSchema,
    ...(spec.outputShape ? { outputShape: spec.outputShape } : {}),
  };
  return deliver(taskFileName, JSON.stringify(envelope));
}

/** 带参调用投递（B2）：打包调用信封 → 签名 → 摆渡。域 1 不读注册表、不碰函数实现，
 *  只声明「调哪个函数、带什么参数」，实现由域 3 按 codeHash 从注册表取。 */
export function signAndDeliverCall(envelope: CallEnvelope): DeliveryResult {
  return deliver(callFileName, JSON.stringify(envelope));
}

/** 注册制品投递（B 路径）：整份注册信封（代码 + 清单 + 函数名）签名后摆渡。
 *  域 1 不指定版本、不声明资源上限——版本由注册表按同名额分配，limits 由平台预算覆盖，
 *  这两项写在信封里就等于把「覆盖已上线实现」与「给自己放宽预算」的权力发给了生成侧。 */
export function signAndDeliverRegister(envelope: RegisterEnvelope): DeliveryResult {
  return deliver(registerFileName, JSON.stringify(envelope));
}
