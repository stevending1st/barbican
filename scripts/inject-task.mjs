// 演示注入工具（PRD 6.2：场景 2/4 的预置代码直接注入投递链路）：
// 读取代码文件 → Ed25519 私钥签名 → 写 tmp/outbound/{taskId}.task.ts + {taskId}.sig，
// 城门照常三重校验摆渡，沙箱兜住绕过斥候审查的代码。
// 用法：node scripts/inject-task.mjs <代码文件> [--task-id <uuid>] [--key <私钥路径>]
//   例：node scripts/inject-task.mjs demo/infinite-loop.ts
// 零依赖：仅 node 内建；文件名约定内联于此，与 packages/shared/src/protocol.ts 的
// taskFileName/sigFileName 保持同步（root 脚本解析不到 workspace 包）。
// 安全说明：演示道具；私钥默认 keys/scout-private.pem（gitignore 拦截，不入库）。
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID, createPrivateKey, sign } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const keysDir = join(repoRoot, 'keys');
const outboundDir = join(repoRoot, 'tmp', 'outbound');

// ---- 参数解析 ----
let codeFile = null;
let taskId = randomUUID(); // 默认 UUID v4（FR-105 约定）
let keyPath = resolve(repoRoot, process.env.SCOUT_PRIVATE_KEY_PATH ?? join(keysDir, 'scout-private.pem'));
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--task-id' && i + 1 < args.length) taskId = args[++i];
  else if (args[i] === '--key' && i + 1 < args.length) keyPath = resolve(repoRoot, args[++i]);
  else if (!codeFile && !args[i].startsWith('--')) codeFile = args[i];
  else {
    console.error(`[inject] 未知参数或缺少取值: ${args[i]}`);
    process.exit(1);
  }
}
if (!codeFile) {
  console.error('用法: node scripts/inject-task.mjs <代码文件> [--task-id <uuid>] [--key <私钥路径>]');
  console.error('[inject] 演示道具: demo/fetch-exfil.ts, demo/infinite-loop.ts');
  process.exit(1);
}
if (!existsSync(codeFile)) {
  console.error(`[inject] 代码文件不存在: ${codeFile}`);
  process.exit(1);
}
if (!existsSync(keyPath)) {
  console.error(`[inject] 私钥不存在: ${keyPath}（先运行 pnpm gen-keys）`);
  process.exit(1);
}

// ---- 签名落盘（与斥候 sign-deliver 同约定：原始字节、hex 签名）----
const raw = readFileSync(codeFile); // 原始字节，不做编码/换行归一化（FR-105）
const privateKey = createPrivateKey(readFileSync(keyPath, 'utf8'));
const sigHex = sign(null, raw, privateKey).toString('hex'); // 64 字节 → 128 hex（M3 城门验签契约）

mkdirSync(outboundDir, { recursive: true });
writeFileSync(join(outboundDir, `${taskId}.task.ts`), raw); // 文件名约定内联，见文件头
writeFileSync(join(outboundDir, `${taskId}.sig`), sigHex, 'utf8');

console.log(`[inject] 已注入: tmp/outbound/${taskId}.task.ts + .sig（签名私钥: ${keyPath}）`);
console.log('[inject] 城门将照常三重校验摆渡；沙箱侧结果请看三终端日志。');
