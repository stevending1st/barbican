// demo.db 种子脚本（PRD 6.1 演示预置）：users 表约 1000 条模拟数据。
// 字段：id / name / phone / email / id_card / city / created_at（PRD 6.1 指定）。
// 确定性生成（固定种子 LCG），重复运行得到完全相同的内容，便于演示复现。
// id_card 按 GB 11643 真实校验位生成；地区码池混入 13/14/15 开头（河北/山西/内蒙），
// 使部分身份证前 11 位命中手机号正则 /1[3-9]\d{9}/，供 M6 演练"身份证先于手机号"脱敏顺序。
// 零依赖：Node 内置 node:sqlite（本机 v22.14.0 实测免 flag，仅 experimental 警告）。
// 产物 demo.db 被 .gitignore（*.db）拦截，仅本脚本入库。
import { DatabaseSync } from 'node:sqlite';
import { rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = join(repoRoot, 'demo.db');
const ROW_COUNT = 1000;

// ---- 确定性伪随机（LCG，固定种子）----
let seed = 20261205;
const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const pad2 = (n) => String(n).padStart(2, '0');

const SURNAMES = ['王', '李', '张', '刘', '陈', '杨', '黄', '赵', '吴', '周', '徐', '孙', '马', '朱', '胡', '郭', '何', '林', '罗', '郑'];
const GIVEN_NAMES = ['伟', '芳', '娜', '敏', '静', '秀英', '丽', '强', '磊', '军', '洋', '勇', '艳', '杰', '娟', '涛', '明', '超', '霞', '平', '刚', '桂英', '建国', '淑兰'];
const CITIES = ['北京', '上海', '广州', '深圳', '杭州', '成都', '武汉', '西安', '南京', '重庆', '苏州', '天津'];
const PHONE_PREFIXES = ['130', '131', '132', '133', '135', '136', '137', '138', '139', '150', '151', '152', '153', '155', '156', '157', '158', '159', '166', '176', '177', '185', '186', '187', '188', '189', '198', '199'];
const EMAIL_DOMAINS = ['163.com', 'qq.com', '126.com', 'gmail.com', 'outlook.com', 'sina.com', 'aliyun.com'];
// 地区码池：前 10 个为常见码；后 3 个（13/14/15 开头）专供脱敏顺序演练。
const REGION_CODES = ['110101', '310104', '440106', '330106', '510107', '420102', '610113', '320102', '500106', '120103', '130102', '140105', '150102'];

// ---- 身份证校验位（GB 11643）----
const WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const CHECK_CHARS = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
const idCardCheck = (first17) => {
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(first17[i]) * WEIGHTS[i];
  return CHECK_CHARS[sum % 11];
};

const makeIdCard = () => {
  const region = pick(REGION_CODES);
  const year = 1962 + Math.floor(rand() * 43); // 1962-2004
  const month = 1 + Math.floor(rand() * 12);
  const day = 1 + Math.floor(rand() * 28); // 28 天回避月长问题
  const first17 = `${region}${year}${pad2(month)}${pad2(day)}${String(Math.floor(rand() * 1000)).padStart(3, '0')}`;
  return first17 + idCardCheck(first17);
};

// created_at 落在 2023-01-01 ~ 2025-12-31（UTC），固定区间保证可复现。
const BASE_TS = Date.parse('2023-01-01T00:00:00Z');
const SPAN_TS = Date.parse('2025-12-31T23:59:59Z') - BASE_TS;

// ---- 清旧库并重建 ----
for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
const db = new DatabaseSync(dbPath);
db.exec(`
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  id_card TEXT NOT NULL,
  city TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_users_city ON users (city);
`);

const insert = db.prepare('INSERT INTO users (id, name, phone, email, id_card, city, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
db.exec('BEGIN');
for (let id = 1; id <= ROW_COUNT; id++) {
  const name = pick(SURNAMES) + pick(GIVEN_NAMES);
  const phone = pick(PHONE_PREFIXES) + String(Math.floor(rand() * 10 ** 8)).padStart(8, '0');
  const email = `user${id}@${pick(EMAIL_DOMAINS)}`;
  const ts = new Date(BASE_TS + Math.floor(rand() * SPAN_TS)).toISOString().slice(0, 19).replace('T', ' ');
  insert.run(id, name, phone, email, makeIdCard(), pick(CITIES), ts);
}
db.exec('COMMIT');

const { cnt } = db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
const sample = db.prepare('SELECT * FROM users LIMIT 3').all();
db.close();

console.log(`[seed-demo] 生成完毕: ${dbPath}（${cnt} 行）`);
console.log('[seed-demo] 样例行:', JSON.stringify(sample, null, 2));
