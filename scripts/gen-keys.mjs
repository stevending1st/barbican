// M1 密钥生成脚本：Ed25519 密钥对（FR-105：私钥从环境变量指定的文件路径加载）
// 产物：keys/scout-private.pem（PKCS#8 私钥 → 域1 斥候，用于签名）
//       keys/gate-public.pem（SPKI 公钥 → 域2 城门，用于验签）
// 安全：keys/ 与 *.pem 均被 .gitignore 拦截，私钥绝不入库。
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const keysDir = join(repoRoot, 'keys');
const names = ['scout-private.pem', 'gate-public.pem', 'pseudonym-salt.bin'];

if (!process.argv.includes('--force')) {
  const existing = names.filter((n) => existsSync(join(keysDir, n)));
  if (existing.length > 0) {
    console.error(`[gen-keys] 已存在: keys/${existing.join(', keys/')}`);
    console.error('[gen-keys] 如确需覆盖请显式传 --force（覆盖私钥后旧签名全部失效）。');
    process.exit(1);
  }
}

const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

mkdirSync(keysDir, { recursive: true });
writeFileSync(join(keysDir, 'scout-private.pem'), privateKey);
writeFileSync(join(keysDir, 'gate-public.pem'), publicKey);
writeFileSync(join(keysDir, 'pseudonym-salt.bin'), randomBytes(32));

console.log('[gen-keys] 生成完毕:');
console.log('  keys/scout-private.pem  PKCS#8 私钥 → 域1（斥候，签名）');
console.log('  keys/gate-public.pem    SPKI 公钥 → 域2（城门，验签）');
console.log('  keys/pseudonym-salt.bin 32 字节 HMAC 盐 → 域3（瓮城，假名化，FR-307）');
console.log('[gen-keys] 启动时以环境变量注入文件路径（FR-105 / FR-203 / FR-307）:');
console.log('  SCOUT_PRIVATE_KEY_PATH=<仓库根>/keys/scout-private.pem');
console.log('  GATE_PUBLIC_KEY_PATH=<仓库根>/keys/gate-public.pem');
console.log('  PSEUDONYM_SALT_PATH=<仓库根>/keys/pseudonym-salt.bin');