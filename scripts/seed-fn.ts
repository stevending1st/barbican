import {
  registerFunction,
  registerService,
  promoteService,
  findByNameVersion,
  listFunctions,
  closeRegistry,
} from '../apps/barbican/src/registry.ts';
import type { FunctionManifest } from '@barbican/shared';

const CODE = [
  "import { db, params } from '@barbican/cap';",
  "const raw = Number(params.topN ?? 5);",
  "const n = Number.isFinite(raw) ? Math.max(1, Math.min(Math.trunc(raw), 20)) : 5;",
  "const rows = await db.query(",
  "  'SELECT region AS 地区, COUNT(*) AS 资源数 FROM gov_resources GROUP BY region ORDER BY 资源数 DESC LIMIT ?',",
  "  [n],",
  ");",
  "export default rows;",
].join('\n');

const manifest: FunctionManifest = {
  name: 'region-catalog-rank',
  version: '1.0.0',
  summary: '按地区统计政务数据资源条数并取前 N 名',
  specId: 'spec-region-rank',
  inputs: [{ name: 'topN', type: 'number', required: false, description: '返回前 N 个地区，1-20，默认 5' }],
  outputSchema: [
    { name: '地区', type: 'string', description: '省级行政区名' },
    { name: '资源数', type: 'number', description: '该地区可申请资源条数' },
  ],
  outputShape: 'array',
  limits: { maxMemoryBytes: 8 * 1024 * 1024, maxExecMs: 3000, maxResultRows: 20 },
  caveats: ['统计口径为目录条目数，不代表数据质量或可用性'],
};

const reg = registerFunction({ code: CODE, manifest });
// 幂等：同名同版本不覆盖是注册表的硬规则（避免已上线实现被悄悄换掉），
// 所以重复执行本脚本时走「取回既有制品 → 确保挂了服务 → 确保上线」。
const existing = reg.ok ? reg.fn : findByNameVersion(manifest.name, manifest.version);
if (!existing) {
  console.error('注册失败：', reg.ok ? '读取既有制品失败' : reg.reason);
  process.exit(1);
}
if (reg.ok) console.log('已注册', existing.name + '@' + existing.version, existing.codeHash.slice(0, 20) + '…');
else console.log('已存在，跳过注册：', existing.name + '@' + existing.version);

const svcOk = registerService(existing.id, { endpoint: 'fn://region-catalog-rank' });
if (!svcOk.ok && !svcOk.reason.includes('未')) {
  // 重复挂服务会失败一次；只要随后能上线，说明既有服务实例可用，不算错误。
  console.log('挂服务：', svcOk.reason);
}
const up = promoteService(manifest.name, manifest.version);
if (!up.ok) {
  console.error('上线失败：', up.reason);
  process.exit(1);
}
console.log('已上线 status=', up.service.status);
console.log('现有制品：', listFunctions(10).map((f) => `${f.name}@${f.version}`).join(' · '));
closeRegistry();
