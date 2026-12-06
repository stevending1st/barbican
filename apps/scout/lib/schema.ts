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

/** 政务目录两表 DDL（FR-102：同样只发布表结构，不含任何数据行）。
 *  列名与 scripts/import-gov-catalog.py 的导入映射一致；由该脚本从 xlsx 生成。 */
export const GOV_SCHEMA_DDL = `CREATE TABLE gov_resources (
  seq INTEGER,
  source_code TEXT,
  resource_id TEXT UNIQUE,
  resource_name TEXT,
  provider TEXT,
  description TEXT,
  notes TEXT,
  source_type TEXT,
  data_type TEXT,
  open_type TEXT,
  open_type_desc TEXT,
  region TEXT,
  update_cycle_days TEXT,
  update_frequency TEXT,
  data_volume INTEGER,
  raw_json_file TEXT,
  crawl_status TEXT,
  error_message TEXT,
  field_count INTEGER,
  field_list TEXT
);

CREATE TABLE gov_fields (
  seq INTEGER,
  source_code TEXT,
  resource_name TEXT,
  provider TEXT,
  region TEXT,
  data_type TEXT,
  open_type TEXT,
  field_count INTEGER,
  field_list_cn TEXT,
  field_list_split TEXT,
  crawl_status TEXT
);`;

/** 字段语义与数据规模（规模属元数据而非数据行；帮助 LLM 控制结果集体量与选表）。 */
export const SCHEMA_NOTES = [
  '字段语义：',
  '【users】用户表，约 1000 行',
  'id: 主键（整数）',
  'name: 姓名',
  'phone: 手机号（11 位）',
  'email: 电子邮箱',
  'id_card: 身份证号（18 位）',
  'city: 城市',
  'created_at: 注册时间（YYYY-MM-DD HH:mm:ss 文本）',
  '',
  '【gov_resources】浙江省政务数据资源目录，约 23897 行',
  'source_code: 数据源编码（与 gov_fields 关联的键）',
  'resource_id: 资源 ID（唯一）',
  'resource_name: 数据资源名称',
  'provider: 提供方（如省政府机构/省政府办公厅）',
  'description: 数据描述（长文本，平均 218 字，最长 3037 字）',
  'open_type_desc: 开放类型说明（无条件开放 / 受限开放）',
  'region: 所属地区（浙江省 / 杭州市 / 金华市 等）',
  'update_frequency: 更新频率',
  'data_volume: 数据量（条）',
  'field_count: 字段数量',
  'field_list: 字段清单（顿号分隔）',
  '',
  '【gov_fields】字段清单，约 23897 行，按 source_code 与 gov_resources 关联',
  'field_list_cn: 字段清单（顿号分隔）',
  'field_list_split: 字段清单（制表符分隔）',
  'crawl_status: 抓取状态',
  '',
  '选表指引：问用户/城市/注册时间 → users；问政务数据资源/提供方/开放类型/字段清单 → gov_resources 或 gov_fields。',
  '角色推断：用户自述身份（如出口商/外贸企业/物流公司）时，先映射到相关资源主题——出口商 → 海关通关/船舶进出港/企业年报/企业信用/市场主体；物流公司 → 船舶定位/运输车辆/危废联单；投资机构 → 企业年报/股东出资/信用评价。用 resource_name LIKE 参数化匹配主题关键词，再用 JOIN ... ON r.source_code = f.source_code 关联字段清单，只取业务列（resource_name / provider / region / open_type_desc / data_volume / field_count / 字段清单摘要）。',
  '技术编码列（source_code / resource_id / raw_json_file）含长数字串，出口脱敏规则会改写其中的手机号样式子串；如需展示资源身份请用 resource_name / provider 等业务列，不要 SELECT 编码列。',
  `所有表查询必须带 LIMIT 或聚合以控制结果集（上限 ${LIMITS.maxResultRows} 行）；gov_resources.description 是长文本，避免 SELECT *，只取需要的列，防止出口体积超限（上限 ${LIMITS.maxResultBytes / 1024} KB）。`,
].join('\n');
