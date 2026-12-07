/** 注册平台自有函数：数据侦察检索（段 1.5）。
 *
 *  与 seed-probe 同一原则：它是平台代码，不是模型生成物——但仍然走与用户函数完全相同的
 *  路径：准入十闸 → 注册表 → 挂服务 → 上线。判定与检索都是「平台在替 AI 看库」，
 *  如果这类调用享有豁免，「所有执行都必须过闸」就只是对外的说法。
 *
 *  幂等：同名同版本不覆盖；重复执行只确保挂服务与上线。 */
import {
  registerFunction,
  registerService,
  promoteService,
  findByNameVersion,
  closeRegistry,
} from '../apps/barbican/src/registry.ts';
import { CATALOG_SEARCH_CODE, CATALOG_SEARCH_SERVICE, type FunctionManifest } from '@barbican/shared';

const manifest: FunctionManifest = {
  name: CATALOG_SEARCH_SERVICE.name,
  version: CATALOG_SEARCH_SERVICE.version,
  summary: '数据侦察：按关键词取回数据目录中命中的真实条目（名称/提供方/字段清单/描述摘录），供域 1 的 AI 判断哪些数据有用',
  specId: 'spec-catalog-search',
  inputs: [
    {
      name: 'request',
      type: 'string',
      required: true,
      description: '检索请求的 JSON（仅平台构造），格式见 shared/catalog-search.ts',
      maxLength: 1000,
    },
  ],
  outputSchema: [
    { name: 'resource_name', type: 'string', description: '资源名称' },
    { name: 'provider', type: 'string', description: '提供方' },
    { name: 'region', type: 'string', description: '地区' },
    { name: 'open_type', type: 'string', description: '开放类型' },
    { name: 'update_frequency', type: 'string', description: '更新频率' },
    { name: 'data_volume', type: 'number', description: '目录登记数据量（条）' },
    { name: 'field_count', type: 'number', description: '字段数量' },
    { name: 'field_list', type: 'string', description: '字段清单（顿号分隔，已摘录）' },
    { name: 'description', type: 'string', description: '描述摘录' },
  ],
  outputShape: 'array',
  // 单次查询（1 个聚合排序 SELECT），远落在 A3 的 32 次预算内；行数上限 60 + 摘录，行宽可控。
  limits: { maxMemoryBytes: 8 * 1024 * 1024, maxExecMs: 3000, maxResultRows: 80 },
  caveats: [
    '检索基于目录元数据的名称/字段清单/描述匹配，不代表该资源的数据质量或口径可用性',
    'field_list 与 description 为摘录，完整内容以目录原文为准',
  ],
};

const reg = registerFunction({ code: CATALOG_SEARCH_CODE, manifest });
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

const svc = registerService(existing.id, { endpoint: 'fn://catalog-search' });
if (!svc.ok && !svc.reason.includes('未')) console.log('挂服务：', svc.reason);
const up = promoteService(manifest.name, manifest.version);
if (!up.ok) {
  console.error('上线失败：', up.reason);
  process.exit(1);
}
console.log('已上线 status=', up.service.status);
closeRegistry();
