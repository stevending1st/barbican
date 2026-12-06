// M6 单元：FR-305 脱敏规则 + 顺序演练（已纳入版本控制，根目录 pnpm test）。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
// sanitize.ts 仅 type-only 导入（@barbican/shared 类型），零运行时依赖。
import { sanitizeText, sanitizeRows } from '../apps/barbican/src/sanitize.ts';

let pass = 0;
const failures: string[] = [];
const check = (name: string, actual: string, expected: string): void => {
  if (actual === expected) pass += 1;
  else failures.push(`${name}：预期「${expected}」，实际「${actual}」`);
};

// —— 单文本模式（PRD 字面规则）——
check('身份证 18 位整替', sanitizeText('110101198802091711'), '[身份证]');
check('身份证含 X 校验位', sanitizeText('11010119880209171X'), '[身份证]');
check('手机号 11 位', sanitizeText('15584592338'), '[手机号]');
check('邮箱', sanitizeText('user1@aliyun.com'), '[邮箱]');
check('路径 /etc', sanitizeText('read /etc/passwd failed'), 'read [路径] failed');
check('路径 /data', sanitizeText('open /data/demo.db'), 'open [路径]');
check('路径 /home', sanitizeText('/home/x/y'), '[路径]');
check('路径 /var', sanitizeText('/var/log/app.log'), '[路径]');
check('路径 /usr', sanitizeText('/usr/bin/env'), '[路径]');
check('路径 /tmp', sanitizeText('/tmp/inbound/a.task.ts'), '[路径]');

// —— 顺序演练（PRD 硬性：身份证先于手机号）——
// 13 地区码身份证的前 11 位「13010219900」命中 /1[3-9]\d{9}/；
// 若手机号正则先跑会截断为「[手机号]」+残余数字；身份证先跑则整体替换。
const idWith13 = '130102199001011234';
check('顺序演练：13 地区身份证不被手机号正则截断', sanitizeText(idWith13), '[身份证]');
if (/1[3-9]\d{9}/.test(idWith13)) pass += 1;
else failures.push('顺序演练对照：样例前 11 位未命中手机号正则（演练无意义）');

// —— 单串多敏感值 ——
check('手机号+邮箱同串', sanitizeText('contact 13812345678 or a@b.com'), 'contact [手机号] or [邮箱]');

// —— 混合行（字符串值脱敏、非字符串透传、键不变）——
const row = {
  id: 1,
  name: '徐刚',
  phone: '15584592338',
  email: 'user1@aliyun.com',
  id_card: '110101198802091711',
  city: '成都',
  created_at: '2025-05-05 12:12:00',
  nothing: null,
  flag: true,
};
const sanitized = sanitizeRows([row])[0];
check('Row.phone', String(sanitized.phone), '[手机号]');
check('Row.email', String(sanitized.email), '[邮箱]');
check('Row.id_card', String(sanitized.id_card), '[身份证]');
check('Row.name（无敏感模式不变）', String(sanitized.name), '徐刚');
check('Row.created_at（日期文本不变）', String(sanitized.created_at), '2025-05-05 12:12:00');
check('Row.id（数字透传）', String(sanitized.id), '1');
check('Row.flag（布尔透传）', String(sanitized.flag), 'true');
check('Row.nothing（null 透传）', String(sanitized.nothing), 'null');
check('Row 键序不变', Object.keys(sanitized).join(','), Object.keys(row).join(','));

// —— 错误消息脱敏（PRD：防数据库绝对路径泄露）——
check('错误消息路径脱敏', sanitizeText('SQL 执行失败: 无法打开 /data/barbican/demo.db （readonly）'), 'SQL 执行失败: 无法打开 [路径] （readonly）');
check('超时消息不变', sanitizeText('执行超时（超过 5000ms）'), '执行超时（超过 5000ms）');

// —— 空值 ——
check('空串', sanitizeText(''), '');
if (sanitizeRows([]).length === 0) pass += 1;
else failures.push('空行数组应返回空数组');

console.log(`M6 脱敏单元：${pass}/${pass + failures.length} 通过`);
for (const f of failures) console.log('✗', f);
process.exit(failures.length > 0 ? 1 : 0);
