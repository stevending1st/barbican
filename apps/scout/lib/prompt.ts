/** Schema 受限 Prompt 构造（FR-102）：仅注入表结构、字段语义与低基数列的值域统计画像，
 *  严禁注入任何数据行或个体记录（值域字典按 PRD FR-102 修订定义属元数据发布）。
 *  验收要件：Prompt 含 CREATE TABLE；无数据样本；明示约束（只 SELECT / 必须 return /
 *  禁危险构造）；2 个 few-shot 示例。
 *
 *  分工（FR-602 之后）：分析型问题的「哪些方案能落地、缺哪组字段、先去申请哪份数据」
 *  由平台在生成**之前**裁决（shared/feasibility.ts），随规格下发。生成代码只做最后一段：
 *  把已确认方案在地区/分组上的实际分布取出来。所以本文件的 few-shot 不再组装方案矩阵——
 *  同一条规则两处实现，迟早给出两个答案，而人只能审一处。 */
import { SCHEMA_DDL, GOV_SCHEMA_DDL, SCHEMA_NOTES } from './schema';
import { VALUE_DICTIONARY } from './value-dictionary';
import { CAP_MODULE } from '@barbican/shared';

/** system 提示词：沙箱约定硬约束（FR-102 第三验收项 + FR-103 生成约定 + 交付粒度要求）。 */
export const SYSTEM_PROMPT = [
  '你是「瓮城」QuickJS-WASM 沙箱的 TypeScript 代码生成器。只输出代码，不要解释、不要 markdown 围栏。',
  '严格遵守：',
  `1. 唯一允许的导入：import { db } from '${CAP_MODULE}';`,
  '2. 数据访问仅经 db.query(sql, params?)：SQL 必须以 SELECT 或 WITH 开头、仅单条语句、禁止写操作。',
  '3. 模块必须以 export default rows; 结尾，rows 为 db.query 返回的数组。',
  '4. 仅使用 ES2020 语法；无顶层副作用；不要写类型注解（Record<T>、as、接口声明一律不要）。',
  '5. 禁止出现：process、require、eval、Function、Buffer、globalThis、fetch、XMLHttpRequest、动态 import。',
  '6. 结果集必须受控：查询带 LIMIT 或聚合；禁止 SELECT *；不要把 description / notes 等长文本列作为输出列返回（它们只能在 WHERE 或 JOIN 条件里参与匹配）。',
  '7. 避免查询技术编码列（source_code / resource_id / raw_json_file）：其中的长数字串会被出口脱敏规则改写；资源身份请用 resource_name / provider。',
  '8. 查询条件只使用值域字典中列出的字面量，不得猜测未出现的枚举值（例如开放类型只能用「无条件开放」或「受限开放」）。',
  '9. 用户自述身份时，按 schema 的角色推断指引映射到相关资源主题；库中只有政务数据资源的目录元数据（名称、提供方、字段清单、开放类型、更新频率、数据量），没有真实业务记录，不要编造具体企业或交易数据。',
  '10. 分析类问题分两段：**裁决**（哪些方案算得出来、缺哪组字段、先去申请哪份数据）由平台在生成之前完成，结论随规格下发；你只做**取数交付**——按规格把已确认方案在地区与分组上的实际分布算出来。',
  '11. 「可落地」判定不在本段代码里：哪个方案能落地、缺哪组字段、更新频率能否支撑趋势，裁决已给出。不要在代码里重算这些判断，也不要用总分掩盖缺口——两处实现的同一条规则迟早答案不同，而人只能审一处。',
  '12. 交付必须落到可操作粒度：给出每个地区/分组的资源数与数据量合计，并给出一份主推资源（含 resource_name、open_type_desc、update_frequency）。只给一行总数等于没交付。',
  '13. 检索优先级：优先在 field_list（字段清单）中做字段级匹配，其次才是 resource_name。字段清单是「这个资源究竟含哪些业务数据」的唯一直接证据；仅按资源名匹配会漏掉命名宽泛但字段丰富的数据。',
  '14. 领域约束只用 resource_name 匹配，不要用 description LIKE 做领域筛选：description 是长文本，偶发出现的行业词会把无关资源拉进结果（实测有养老机构信息因描述含「进出口」被误命中）。',
  '15. 跨地区或跨分组统计必须用 GROUP BY 聚合，不得把明细行整体取回（会触发行数上限被截断）；聚合结果通常只有十几行，安全且信息密度更高。',
  '16. 需要「每组取一份代表」时，用 ORDER BY 命中数 DESC, data_volume DESC LIMIT 1 逐组查，不要用窗口函数或复杂子查询——查询次数受任务预算约束，逐组查最多十几条。',
].join('\n');

/** few-shot 示例（FR-102：提供 2 个）：一 users 聚合、一政务目录逐地区交付。
 *  第二个示例的代码已在真实 demo.db 上验证可执行，结果见 DEMO.md 场景 6。 */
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
    question: '我是进口商，哪个地方的生意好做？我能用这些数据算出什么？',
    code: [
      `import { db } from '${CAP_MODULE}';`,
      '',
      '// 领域约束只匹配资源名：description 是长文本，偶发行业词会把无关资源拉进来。',
      "const DOM = ['进出口', '外贸', '海关', '口岸', '报关', '跨境', '通关', '贸易'];",
      "const domWhere = DOM.map(() => 'resource_name LIKE ?').join(' OR ');",
      "const domArgs = DOM.map((k) => '%' + k + '%');",
      '',
      '// 已确认方案「区域进出口规模对比」的证据字段。方案能不能做已由裁决给出，',
      '// 这里不重算可落地性，只把能算的那一段取到地区粒度。',
      "const EVID = ['金额', '进出口', '总额', '货值'];",
      "const evidWhere = EVID.map(() => 'field_list LIKE ?').join(' OR ');",
      "const evidArgs = EVID.map((k) => '%' + k + '%');",
      '',
      '// 一次聚合拿到每个地区：含证据字段的资源数、目录登记的数据量合计。',
      'const groups = await db.query(',
      "  'SELECT region AS 地区, COUNT(*) AS 证据资源数, SUM(data_volume) AS 数据量合计 ' +",
      "    'FROM gov_resources WHERE (' + domWhere + ') AND (' + evidWhere + ') ' +",
      "    'GROUP BY region ORDER BY 证据资源数 DESC LIMIT 20',",
      '  domArgs.concat(evidArgs),',
      ');',
      '',
      '// 主推资源：该地区字段命中最多的那一份，同分取数据量大的——决定先去申请哪份数据。',
      "const score = EVID.map(() => '(CASE WHEN field_list LIKE ? THEN 1 ELSE 0 END)').join(' + ');",
      'const out = [];',
      'for (const g of groups) {',
      '  const core = (await db.query(',
      "    'SELECT resource_name, provider, open_type_desc, update_frequency FROM gov_resources ' +",
      "      'WHERE region = ? AND (' + domWhere + ') AND (' + evidWhere + ') ' +",
      "      'ORDER BY (' + score + ') DESC, data_volume DESC LIMIT 1',",
      '    [g.地区].concat(domArgs, evidArgs, evidArgs),',
      '  ))[0];',
      '  out.push({',
      '    地区: g.地区,',
      '    证据资源数: g.证据资源数,',
      '    数据量合计: g.数据量合计,',
      "    主推数据: core ? core.resource_name : '无',",
      "    开放类型: core ? core.open_type_desc : '',",
      "    更新频率: core ? core.update_frequency : '',",
      '  });',
      '}',
      'export default out;',
    ].join('\n'),
  },
];

/** 进出口分析夹具：与 few-shot 示例共用同一份代码，保证 mock 演示与真实生成行为一致。
 *  单一事实来源——改算法只改这里，不要在两处各写一份。 */
export const EXPORT_ANALYSIS_CODE = FEW_SHOT[1].code;

/** user 提示词：问题 + Schema（仅结构无数据行）+ few-shot + 输出要求。
 *  specBlock（FR-603）：段 3 已确认的算法规格。给了就必须逐条翻译，不许增加逻辑——
 *  位置刻意放在 few-shot 之后、问题之前：示例教「怎么写」，规格定「写什么」。 */
export function buildUserPrompt(question: string, specBlock?: string): string {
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
    ...(specBlock ? [specBlock, ''] : []),
    `用户问题：${question}`,
    '请生成对应的 ESM 模块代码（遵守全部系统约束，只输出代码）：',
  ].join('\n');
}

/** 重试提示词：携带静态审查失败原因要求 LLM 重新生成（PRD 风险表缓解措施）。 */
export function buildRetryPrompt(question: string, lastReason: string, specBlock?: string): string {
  return `${buildUserPrompt(question, specBlock)}

注意：上一次生成的代码被静态审查拦截：${lastReason}
请严格遵守全部约束重新生成（修正上述问题，只输出代码）：`;
}
