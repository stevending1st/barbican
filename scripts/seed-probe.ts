/** 注册平台自有函数：可行性探针（段 2）。
 *
 *  它是平台代码，不是模型生成物——但仍然走与用户函数完全相同的路径：准入十闸 → 注册表 →
 *  挂服务 → 上线。理由是自证：判定规则如果享有豁免，那「所有执行都必须过闸」就只是对外的说法。
 *
 *  幂等：同名同版本不覆盖（已上线实现不得被悄悄换掉）；重复执行只确保挂服务与上线。 */
import {
  registerFunction,
  registerService,
  promoteService,
  findByNameVersion,
  listFunctions,
  closeRegistry,
} from '../apps/barbican/src/registry.ts';
import { PROBE_CODE, PROBE_REQUEST_MAX_CHARS, PROBE_SERVICE, type FunctionManifest } from '@barbican/shared';

const manifest: FunctionManifest = {
  name: PROBE_SERVICE.name,
  version: PROBE_SERVICE.version,
  summary: '可行性探针：按方案集统计各地区字段证据命中与核心资源（只回聚合数）',
  specId: 'spec-feasibility-probe',
  inputs: [
    {
      name: 'request',
      type: 'string',
      required: true,
      description: 'PlanSet 的 JSON（仅平台构造），格式见 shared/feasibility.ts',
      maxLength: PROBE_REQUEST_MAX_CHARS,
    },
  ],
  outputSchema: [
    { name: 'plan', type: 'string', description: '方案名' },
    { name: 'region', type: 'string', description: '地区（该领域无资源时为 null）' },
    { name: 'resources', type: 'number', description: '该地区该领域内至少命中一组字段的资源数' },
    { name: 'hits', type: 'array', description: '各证据组命中数，与方案 need 等长' },
    { name: 'resource_name', type: 'string', description: '该地区字段命中最多的资源（要去申请的那份）' },
    { name: 'provider', type: 'string', description: '资源提供方' },
    { name: 'open_type', type: 'string', description: '开放类型' },
    { name: 'update_frequency', type: 'string', description: '更新频率' },
  ],
  outputShape: 'array',
  // 6 个方案 × （聚合 1 次 + 核心资源 1 次）= 12 次查询，落在 A3 的 32 次任务预算内。
  // 结果行是「方案 × 地区」，地区数受目录规模限制（政务目录当前 11 个地区），上限给到 120。
  limits: { maxMemoryBytes: 8 * 1024 * 1024, maxExecMs: 3000, maxResultRows: 120 },
  caveats: ['探针只统计目录元数据中的字段命中情况，不代表数据质量、颗粒度或可用性'],
};

const reg = registerFunction({ code: PROBE_CODE, manifest });
const existing = reg.ok ? reg.fn : findByNameVersion(manifest.name, manifest.version);
if (!existing) {
  console.error('注册失败：', reg.ok ? '读取既有制品失败' : reg.reason);
  process.exit(1);
}
if (reg.ok) {
  console.log('已注册', `${existing.name}@${existing.version}`, `${existing.codeHash.slice(0, 20)}…`);
} else {
  console.log('已存在，跳过注册：', `${existing.name}@${existing.version}`);
}

const svc = registerService(existing.id, { endpoint: 'fn://feasibility-probe' });
if (!svc.ok && !svc.reason.includes('未')) console.log('挂服务：', svc.reason);
const up = promoteService(manifest.name, manifest.version);
if (!up.ok) {
  console.error('上线失败：', up.reason);
  process.exit(1);
}
console.log('已上线 status=', up.service.status);
console.log('现有制品：', listFunctions(10).map((f) => `${f.name}@${f.version}`).join(' · '));
closeRegistry();
