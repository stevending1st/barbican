/** Schema 受限 Prompt 构造（FR-102）：仅注入表结构、字段语义与低基数列的值域统计画像，
 *  严禁注入任何数据行或个体记录（值域字典按 PRD FR-102 修订定义属元数据发布）。
 *  验收要件：Prompt 含 CREATE TABLE；无数据样本；明示约束（只 SELECT / 必须 return /
 *  禁危险构造）；2 个 few-shot 示例。 */
import { SCHEMA_DDL, GOV_SCHEMA_DDL, SCHEMA_NOTES } from './schema';
import { VALUE_DICTIONARY } from './value-dictionary';
import { CAP_MODULE } from '@barbican/shared';

/** system 提示词：沙箱约定硬约束（FR-102 第三验收项 + FR-103 生成约定）。 */
export const SYSTEM_PROMPT = [
  '你是「瓮城」QuickJS-WASM 沙箱的 TypeScript 代码生成器。只输出代码，不要解释、不要 markdown 围栏。',
  '严格遵守：',
  `1. 唯一允许的导入：import { db } from '${CAP_MODULE}';`,
  '2. 数据访问仅经 db.query(sql, params?)：SQL 必须以 SELECT 或 WITH 开头、仅单条语句、禁止写操作。',
  '3. 模块必须以 export default rows; 结尾，rows 为 db.query 返回的数组。',
  '4. 仅使用 ES2020 语法；无顶层副作用。',
  '5. 禁止出现：process、require、eval、Function、Buffer、globalThis、fetch、XMLHttpRequest、动态 import。',
  '6. 结果集必须受控：查询带 LIMIT 或聚合；禁止 SELECT *；不要读取长文本列（如 description），只取需要的列。',
  '7. 避免查询技术编码列（source_code / resource_id / raw_json_file）：其中的长数字串会被出口脱敏规则改写；资源身份请用 resource_name / provider。',
  '8. 查询条件只使用值域字典中列出的字面量，不得猜测未出现的枚举值（例如开放类型只能用「无条件开放」或「受限开放」）。',
  '9. 用户自述身份时，按 schema 的角色推断指引映射到相关资源主题；只查目录元数据，库中没有真实业务记录，不要编造具体企业数据。',
].join('\n');

/** few-shot 示例（FR-102：提供 2 个）：一 users 聚合、一 gov_resources 参数化，均演示白名单导入、LIMIT 与 export default 契约。 */
const FEW_SHOT = [
  {
    question: '统计各城市用户数量分布',
    code: [
      `import { db } from '${CAP_MODULE}';`,
      "const rows = await db.query('SELECT city, COUNT(*) AS cnt FROM users GROUP BY city ORDER BY cnt DESC');",
      'export default rows;',
    ].join('\n'),
  },
  {
    question: '我是出口商，有什么对我有用的数据吗？',
    code: [
      `import { db } from '${CAP_MODULE}';`,
      "const themes = ['%海关%', '%船舶%', '%企业年报%', '%信用%'];",
      "const rows = await db.query('SELECT r.resource_name, r.provider, r.region, r.open_type_desc, r.data_volume, r.field_count FROM gov_resources r WHERE r.resource_name LIKE ? OR r.resource_name LIKE ? OR r.resource_name LIKE ? OR r.resource_name LIKE ? ORDER BY r.data_volume DESC LIMIT 20', themes);",
      'export default rows;',
    ].join('\n'),
  },
];

/** user 提示词：问题 + Schema（仅结构无数据行）+ few-shot + 输出要求。 */
export function buildUserPrompt(question: string): string {
  const examples = FEW_SHOT.map(
    (ex, i) => `示例 ${i + 1}\n问题：${ex.question}\n代码：\n${ex.code}`,
  ).join('\n\n');
  return [
    '数据库 Schema（仅表结构与字段语义，无任何数据行）：',
    SCHEMA_DDL,
    '',
    GOV_SCHEMA_DDL,
    '',
    SCHEMA_NOTES,
    '',
    '值域字典（低基数列的统计画像，非数据行、不含个体记录）：',
    VALUE_DICTIONARY,
    '',
    examples,
    '',
    `用户问题：${question}`,
    '请生成对应的 ESM 模块代码（遵守全部系统约束，只输出代码）：',
  ].join('\n');
}

/** 重试提示词：携带静态审查失败原因要求 LLM 重新生成（PRD 风险表缓解措施）。 */
export function buildRetryPrompt(question: string, lastReason: string): string {
  return `${buildUserPrompt(question)}

注意：上一次生成的代码被静态审查拦截：${lastReason}
请严格遵守全部约束重新生成（修正上述问题，只输出代码）：`;
}
