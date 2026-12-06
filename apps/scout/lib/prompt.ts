/** Schema 受限 Prompt 构造（FR-102）：仅注入表结构、字段语义与低基数列的值域统计画像，
 *  严禁注入任何数据行或个体记录（值域字典按 PRD FR-102 修订定义属元数据发布）。
 *  验收要件：Prompt 含 CREATE TABLE；无数据样本；明示约束（只 SELECT / 必须 return /
 *  禁危险构造）；2 个 few-shot 示例。
 *
 *  分析型生成策略（本版）：三段式——筛选（哪些资源相关）→ 组装（哪些能被拼成指标）
 *  → 交付（能算出什么结论、缺什么、先去取哪份数据）。只做第一段就是"推荐数据源"，
 *  用户拿不到任何可用的东西；必须走到第三段。
 *  证据层级：领域层只认 resource_name（description 长文本会偶发行业词造成污染），
 *  价值层认 field_list（字段清单是"这个资源能算什么"的唯一直接证据）。 */
import { SCHEMA_DDL, GOV_SCHEMA_DDL, SCHEMA_NOTES } from './schema';
import { VALUE_DICTIONARY } from './value-dictionary';
import { CAP_MODULE } from '@barbican/shared';

/** system 提示词：沙箱约定硬约束（FR-102 第三验收项 + FR-103 生成约定 + 分析型产出要求）。 */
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
  '10. 分析类问题必须走完三段：①筛选——用 resource_name 匹配领域词锁定业务范围；②组装——把散落资源按「业务指标」归并，判断每组必需的字段证据是否齐备；③交付——输出可执行方案（能算出什么、用哪份数据、缺什么）。只输出资源排名、评分或推荐清单属于未完成，用户拿不到任何可用的东西。',
  '11. 检索优先级：优先在 field_list（字段清单）中做字段级匹配，其次才是 resource_name。字段清单是「这个资源究竟含哪些业务数据」的唯一直接证据；仅按资源名匹配会漏掉命名宽泛但字段丰富的数据。',
  '12. 领域约束只用 resource_name 匹配，不要用 description LIKE 做领域筛选：description 是长文本，偶发出现的行业词会把无关资源拉进结果（实测有养老机构信息因描述含「进出口」被误命中）。',
  '13. 「可算度」必须按字段证据组判定：一个分析方案需要几组字段（组内任一字段命中即可，组间必须齐备）。缺任一组就说明该结论产不出来，必须在缺口列写明缺哪一组，不得用总分掩盖。',
  '14. 还要校验数据时效是否支撑方案：用「每年」或「不定期」更新的数据做月度趋势分析，结论不成立，必须记为缺口（高频更新数据缺失）。',
  '15. 结论必须可行动：每个方案给出核心资源（resource_name + provider + open_type_desc + update_frequency）。用户拿到的不应只是一句判断，而是「去申请哪份数据、拿到后能算出什么、还缺什么」。',
  '16. 跨地区统计必须用 GROUP BY 聚合，不得把 23897 行明细整体取回（会触发行数上限被截断）；聚合结果通常只有十几行，安全且信息密度更高。',
].join('\n');

/** few-shot 示例（FR-102：提供 2 个）：一 users 聚合、一政务目录的方案矩阵组装。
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
      '// 把"生意好不好做"拆成可验证的分析方案：need 是必需的字段证据组，',
      '// 组内任一字段命中即可，组间必须齐备——缺一组就说明该结论产不出来。',
      'const PLANS = [',
      "  { plan: '区域进出口规模对比', need: [['金额', '进出口', '总额', '货值']], out: '各地进出口总额与规模位次' },",
      "  { plan: '进出口趋势与季节性', need: [['金额', '进出口', '总额'], ['月份', '月度', '统计期', '季度']], out: '月度走势、旺季月份、同比', trend: true },",
      "  { plan: '商品结构与市场匹配', need: [['金额', '进出口'], ['商品', '品类', '税号', '商品编码']], out: '主要品类占比与目标市场' },",
      "  { plan: '通关时效瓶颈', need: [['通关', '放行', '查验'], ['时长', '时效', '天数', '耗时']], out: '平均通关时长与卡点环节' },",
      "  { plan: '口岸物流承载', need: [['吞吐', '集装箱', '货运量', '船舶']], out: '口岸吞吐与运力分布' },",
      "  { plan: '外贸企业集聚与信用', need: [['企业', '纳税人', '市场主体'], ['信用', '失信', '异常', '资质']], out: '外贸企业数量与失信占比' },",
      '];',
      "const like = (f) => '(' + f.map(() => 'field_list LIKE ?').join(' OR ') + ')';",
      "const args = (f) => f.map((k) => '%' + k + '%');",
      'const flat = (arr) => arr.reduce((a, b) => a.concat(b), []);',
      '',
      'const result = [];',
      'for (const p of PLANS) {',
      '  const needArgs = flat(p.need.map(args));',
      "  const groups = p.need.map((g, i) => 'SUM(CASE WHEN ' + like(g) + ' THEN 1 ELSE 0 END) AS g' + i).join(', ');",
      '  // 一次聚合拿到每个地区各证据组的命中数。',
      '  const rows = await db.query(',
      "    'SELECT region, COUNT(*) AS total, ' + groups + ' FROM gov_resources WHERE (' + domWhere + ') AND (' +",
      "      p.need.map((g) => like(g)).join(' OR ') + ') GROUP BY region',",
      '    needArgs.concat(domArgs, needArgs),',
      '  );',
      '  if (!rows.length) {',
      "    result.push({ 方案: p.plan, 可落地: '0/0', 最佳地区: '无', 核心数据: '该领域无对应数据', 开放类型: '', 更新频率: '', 能算出: p.out, 缺口: '目录中不存在承载字段的资源' });",
      '    continue;',
      '  }',
      '  const okRows = rows.filter((r) => p.need.every((g, i) => Number(r[\'g\' + i]) > 0));',
      '  const best = (okRows.length ? okRows : rows).slice().sort((a, b) => Number(b.total) - Number(a.total))[0];',
      '',
      '  // 该地区、该方案下字段命中最多的资源，就是"要先去取的那份数据"。',
      '  const allKeys = flat(p.need);',
      "  const score = allKeys.map(() => '(CASE WHEN field_list LIKE ? THEN 1 ELSE 0 END)').join(' + ');",
      '  const core = (await db.query(',
      "    'SELECT resource_name, provider, open_type_desc, update_frequency FROM gov_resources WHERE region = ? AND (' +",
      "      domWhere + ') AND (' + like(allKeys) + ') ORDER BY (' + score + ') DESC, data_volume DESC LIMIT 1',",
      '    [best.region].concat(domArgs, args(allKeys), args(allKeys)),',
      '  ))[0];',
      '',
      '  // 缺口：缺哪组字段；趋势类方案还要校验更新频率能否支撑。',
      "  const miss = p.need.map((g, i) => (Number(best['g' + i]) > 0 ? null : g[0])).filter((x) => x !== null);",
      "  if (p.trend && core && ['每年', '不定期', null].indexOf(core.update_frequency) >= 0) miss.push('高频更新数据');",
      '  result.push({',
      '    方案: p.plan,',
      "    可落地: okRows.length + '/' + rows.length,",
      '    最佳地区: best.region,',
      "    核心数据: core ? core.resource_name : '无',",
      '    开放类型: core ? core.open_type_desc : \'\',',
      '    更新频率: core ? core.update_frequency : \'\',',
      '    能算出: p.out,',
      "    缺口: miss.length ? miss.join('、') : '无',",
      '  });',
      '}',
      '// 可落地广度优先：按比例而非分子排序（"1/1" 与 "11/11" 都是 100%，但覆盖更广的更有价值）。',
      "const ratio = (v) => { const p = String(v).split('/'); const d = Number(p[1]) || 0; return d ? Number(p[0]) / d : 0; };",
      "const span = (v) => Number(String(v).split('/')[1]) || 0;",
      'result.sort((a, b) => ratio(b.可落地) - ratio(a.可落地) || span(b.可落地) - span(a.可落地));',
      'export default result;',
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
