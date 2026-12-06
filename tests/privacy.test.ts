// FR-307 单元：HMAC 假名化不可逆性 + k-匿名抑制（已纳入版本控制，根目录 pnpm test）。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
import { randomBytes } from 'node:crypto';
import {
  applyPrivacy,
  isQuasiIdentifier,
  isSensitiveColumn,
  pseudonymize,
} from '../apps/barbican/src/privacy.ts';

let pass = 0;
const failures: string[] = [];
const check = (name: string, condition: boolean): void => {
  if (condition) pass += 1;
  else failures.push(name);
};

const salt = randomBytes(32);

// —— 假名化基本性质 ——
const p1 = pseudonymize('宁波某出口企业', salt);
check('假名前缀', p1.startsWith('ps_'));
check('假名长度 = 前缀 + 16 hex', p1.length === 3 + 16);
check('假名不含原值任何字符', !p1.includes('宁波') && !/[\u4e00-\u9fa5]/.test(p1));
check('同盐同值恒定同假名', pseudonymize('宁波某出口企业', salt) === p1);
check('同盐不同值假名不同', pseudonymize('杭州另一企业', salt) !== p1);
check('不同盐同值假名不同', pseudonymize('宁波某出口企业', randomBytes(32)) !== p1);
check('裸 SHA 对比：假名非原始哈希', p1 !== require('node:crypto').createHash('sha256').update('宁波某出口企业').digest('hex'));

// —— 列分类 ——
check('contact_name 判敏感', isSensitiveColumn('contact_name'));
check('enterprise_name 判敏感', isSensitiveColumn('enterprise_name'));
check('id_card 判敏感', isSensitiveColumn('id_card'));
check('resource_name 是公开目录列', !isSensitiveColumn('resource_name'));
check('provider 是公开目录列', !isSensitiveColumn('provider'));
check('region 是公开目录列', !isSensitiveColumn('region'));
check('key_fields 是公开目录列', !isSensitiveColumn('key_fields'));
check('region 判准标识符', isQuasiIdentifier('region'));
check('resource_name 非准标识符', !isQuasiIdentifier('resource_name'));

// —— 行级处理：假名化生效、公开列原样 ——
const rows = [
  { contact_name: '张三', region: '浙江省', resource_name: '钱江海关通关信息', data_volume: 100 },
  { contact_name: '李四', region: '浙江省', resource_name: '船舶进出港报告', data_volume: 200 },
  { contact_name: '王五', region: '杭州市', resource_name: '企业年报信息', data_volume: 300 },
];
const r1 = applyPrivacy(rows, { salt, k: 2 });
check('假名化列数 = 1', r1.pseudonymizedColumns === 1);
check('联系人已假名化', String(r1.rows[0].contact_name).startsWith('ps_'));
check('公开列 resource_name 未变', r1.rows[0].resource_name === '钱江海关通关信息');
check('公开列 region 未变', r1.rows[0].region === '浙江省');
check('k=2 时浙江省组保留', r1.rows.filter((r) => r.region === '浙江省').length === 2);
check('k=2 时杭州市组（1 行）被抑制', !r1.rows.some((r) => r.region === '杭州市'));
check('抑制行数 = 1', r1.suppressedRows === 1);

// —— k=1 禁用抑制；无准标识符列时不抑制 ——
const r2 = applyPrivacy(rows, { salt, k: 1 });
check('k=1 不抑制', r2.suppressedRows === 0 && r2.rows.length === 3);
const noQuasi = [{ contact_name: '赵六', title: 'A' }];
const r3 = applyPrivacy(noQuasi, { salt, k: 5 });
check('无准标识符列不抑制', r3.rows.length === 1 && r3.suppressedRows === 0);

// —— 边界：空数组、disablePseudonym ——
const r4 = applyPrivacy([], { salt });
check('空结果安全返回', r4.rows.length === 0 && r4.suppressedRows === 0);
// 纯公开目录元数据（无敏感标识列）不触发 k-匿名——抑制公开信息无隐私收益。
const publicCatalog = [
  { resource_name: 'A', region: '舟山市', data_volume: 1 },
  { resource_name: 'B', region: '丽水市', data_volume: 2 },
];
const rPublic = applyPrivacy(publicCatalog, { salt, k: 5 });
check('纯公开目录不抑制', rPublic.rows.length === 2 && rPublic.suppressedRows === 0);
const r5 = applyPrivacy(rows, { salt, k: 2, disablePseudonym: true });
check('disablePseudonym 保留原值', r5.rows[0].contact_name === '张三');

if (failures.length > 0) {
  console.error(`FR-307 隐私单元：${pass} 通过，${failures.length} 失败`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`FR-307 隐私单元：${pass}/${pass} 通过（HMAC 假名 + k-匿名 + 公开列白名单）✓`);
