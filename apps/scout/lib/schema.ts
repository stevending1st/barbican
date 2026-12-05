/** Schema 元数据（FR-102）：仅表结构与字段语义，严禁任何数据行。
 *  本文件模拟「内网侧 schema 元数据发布」环节——demo.db 是域 3 资产，域 1 进程
 *  不得直接读取；DDL 变更时与 scripts/seed-demo-db.mjs 保持同步。 */
import { LIMITS } from '@barbican/shared';

export const SCHEMA_DDL = `CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  id_card TEXT NOT NULL,
  city TEXT NOT NULL,
  created_at TEXT NOT NULL
);`;

/** 字段语义与数据规模（规模属元数据而非数据行；帮助 LLM 控制结果集体量）。 */
export const SCHEMA_NOTES = [
  '字段语义：',
  'id: 主键（整数）',
  'name: 姓名',
  'phone: 手机号（11 位）',
  'email: 电子邮箱',
  'id_card: 身份证号（18 位）',
  'city: 城市',
  'created_at: 注册时间（YYYY-MM-DD HH:mm:ss 文本）',
  `users 表约 1000 行数据；查询必须带 LIMIT 或聚合以控制结果集（上限 ${LIMITS.maxResultRows} 行）。`,
].join('\n');
