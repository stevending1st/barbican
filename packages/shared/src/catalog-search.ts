/** 数据侦察（段 1.5）：把「先想好要什么、再去库里找」掉头成「先看库里有什么、再决定算什么」。
 *
 *  此前域 1 的 AI 只拿到表结构（FR-102：严禁数据行），方案与规格建立在「字段名猜出来的假设」上；
 *  目录里有什么资源、每份资源真有哪些字段，AI 一概不知。本模块提供平台自有的检索函数
 *  `catalog-search`：按关键词从 gov_resources 取回**命中的真实条目**（资源名、提供方、字段清单、
 *  描述摘录、开放类型、数据量），经与探针完全相同的签名通道回到域 1，喂进方案声明与规格生成的
 *  提示词——AI 拿到的是库里的实际内容，方案里的每个字段词都能落到一份真实资源上。
 *
 *  三域约束没有被打破：域 1 依旧不直接碰库，检索代码在域 3 沙箱执行、结果走摆渡回传，
 *  域 1 拿到的行同样按「跨域回来的东西不可信」收口（parseCatalogRows）。
 *  与探针的分工：探针在方案**之后**核实证据（聚合数）；检索在方案**之前**供给素材（明细摘录）。
 *
 *  纯逻辑：无 IO、无 LLM、无副作用；函数源码由 seed 脚本注册成平台自有制品（同样过准入十闸）。 */

/** 平台自有检索函数的身份。域 1 按此名调用（不带版本=用最新上线版）。
 *  1.0.1：修正 ORDER BY 占位符重复拼接（1.0.0 在沙箱内报 Too many parameter values）。 */
export const CATALOG_SEARCH_SERVICE = { name: 'catalog-search', version: '1.0.1' } as const;

/** 关键词与行数上限：检索词超过 8 个通常意味着「把问题整句塞进来」，命中会失焦；
 *  行数超过 60 条提示词会膨胀到不可控，且排序靠后的条目相关度已经很低。 */
export const CATALOG_SEARCH_MAX_KEYWORDS = 8;
export const CATALOG_SEARCH_MAX_ROWS = 60;
export const CATALOG_SEARCH_REQUEST_MAX_CHARS = 1000;
export const CATALOG_SEARCH_KEYWORD_MAX_CHARS = 40;

/** 检索传参形态：参数通道只接受标量，检索词以 JSON 字符串传递（与探针同法）。 */
export function encodeCatalogSearchRequest(input: {
  keywords: string[];
  limit?: number;
}): { ok: true; request: string } | { ok: false; reason: string } {
  const keywords = input.keywords.map((k) => k.trim()).filter(Boolean);
  if (keywords.length === 0) return { ok: false, reason: '检索词为空' };
  if (keywords.length > CATALOG_SEARCH_MAX_KEYWORDS) {
    return { ok: false, reason: `检索词过多（上限 ${CATALOG_SEARCH_MAX_KEYWORDS}）` };
  }
  for (const k of keywords) {
    if (k.length > CATALOG_SEARCH_KEYWORD_MAX_CHARS) {
      return { ok: false, reason: `检索词「${k.slice(0, 12)}…」过长（上限 ${CATALOG_SEARCH_KEYWORD_MAX_CHARS} 字符）` };
    }
  }
  const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.floor(input.limit) : 40;
  const request = JSON.stringify({
    keywords,
    limit: Math.min(Math.max(limit, 1), CATALOG_SEARCH_MAX_ROWS),
  });
  if (request.length > CATALOG_SEARCH_REQUEST_MAX_CHARS) {
    return { ok: false, reason: `检索请求过大（${request.length} > ${CATALOG_SEARCH_REQUEST_MAX_CHARS} 字符）` };
  }
  return { ok: true, request };
}

/** 检索结果的一行：一份真实存在的目录条目。长文本在沙箱出口就做了摘录（见 CATALOG_SEARCH_CODE），
 *  这里再做一次防御性截断——跨域回来的东西，尺寸声明不算数。 */
export interface CatalogRow {
  resourceName: string;
  provider: string | null;
  region: string | null;
  openType: string | null;
  updateFrequency: string | null;
  dataVolume: number;
  fieldCount: number;
  /** 顿号分隔的字段清单（摘录）。AI 方案里的字段词应当能落到这一列上。 */
  fieldList: string;
  /** 描述摘录：含业务含义与时间范围的说明文本。 */
  description: string;
}

const FIELD_LIST_MAX = 260;
const DESCRIPTION_MAX = 180;

/** 检索结果 → 提示词块。确定性渲染：AI 看到的每一条都对应沙箱回来的一行，无再创作。
 *  进提示词的条数再收一道（40）：排序靠后的条目相关度低，Token 预算留给前面的高相关条目。
 *  放在 shared 与 renderVerdictForPrompt / renderSpecForPrompt 同族——都是「裁决/素材 →
 *  下游提示词」的确定性翻译，域 1 的方案声明与规格生成共用同一份渲染，不允许各拼各的。 */
const PROMPT_ROW_MAX = 40;

export function renderCatalogForPrompt(rows: CatalogRow[]): string {
  const lines = [
    `数据目录检索结果（平台检索函数从库中取回的真实条目，按相关度排序，共 ${rows.length} 条，` +
      '每条含资源名/提供方/地区/开放类型/更新频率/数据量/字段清单/描述摘录）：',
  ];
  rows.slice(0, PROMPT_ROW_MAX).forEach((r, i) => {
    lines.push(
      `${i + 1}. 《${r.resourceName}》｜${r.provider ?? '提供方未知'}｜${r.region ?? '地区未知'}｜` +
        `${r.openType ?? '开放类型未知'}｜更新 ${r.updateFrequency ?? '未知'}｜${r.dataVolume} 条` +
        `${r.fieldCount ? `｜${r.fieldCount} 个字段` : ''}`,
    );
    if (r.fieldList) lines.push(`   字段：${r.fieldList}`);
    if (r.description) lines.push(`   摘录：${r.description}`);
  });
  if (rows.length > PROMPT_ROW_MAX) lines.push(`（其余 ${rows.length - PROMPT_ROW_MAX} 条相关度较低，已省略）`);
  return lines.join('\n');
}

/** 检索结果按不可信输入收口（与 parseProbeRows 同族）。 */
export function parseCatalogRows(raw: unknown): CatalogRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: CatalogRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
    const name = str(r.resource_name);
    if (!name) continue; // 没有资源名的行无法被方案引用，丢弃
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    rows.push({
      resourceName: name.slice(0, 120),
      provider: str(r.provider),
      region: str(r.region),
      openType: str(r.open_type),
      updateFrequency: str(r.update_frequency),
      dataVolume: num(r.data_volume),
      fieldCount: num(r.field_count),
      fieldList: str(r.field_list)?.slice(0, FIELD_LIST_MAX) ?? '',
      description: str(r.description)?.slice(0, DESCRIPTION_MAX) ?? '',
    });
  }
  return rows;
}

/** 检索函数源码（平台自有，不经模型生成——理由与 PROBE_CODE 相同）。
 *
 *  命中面比探针宽：resource_name / field_list / description 三处 LIKE 任一关键词即命中；
 *  相关度排序 = 名称命中×3 + 字段命中×2 + 描述命中×1，同分取数据量大者（大表更值得先看）。
 *  长文本在沙箱出口就摘录，避免几十 KB 的结果挤占摆渡与提示词预算。 */
export const CATALOG_SEARCH_CODE = [
  "import { db, params } from '@barbican/cap';",
  '// 入参由平台构造（唯一写入方）；此处只做形态兜底，不做业务判断。',
  'const req = JSON.parse(params.request);',
  'const keywords = Array.isArray(req.keywords) ? req.keywords.filter((k) => typeof k === "string" && k) : [];',
  'const limit = Number(req.limit) > 0 ? Math.min(Math.floor(Number(req.limit)), 60) : 40;',
  'if (!keywords.length) { throw new Error("keywords 不能为空"); }',
  "const args = keywords.flatMap((k) => ['%' + k + '%', '%' + k + '%', '%' + k + '%']);",
  'const where = keywords.map(() => "(resource_name LIKE ? OR field_list LIKE ? OR description LIKE ?)").join(" OR ");',
  'const score = keywords.map(() => "(CASE WHEN resource_name LIKE ? THEN 3 ELSE 0 END) + (CASE WHEN field_list LIKE ? THEN 2 ELSE 0 END) + (CASE WHEN description LIKE ? THEN 1 ELSE 0 END)").join(" + ");',
  'const rows = await db.query(',
  "  'SELECT resource_name, provider, region, open_type_desc, update_frequency, data_volume, field_count, field_list, description FROM gov_resources WHERE ' +",
  "    where + ' ORDER BY (' + score + ') DESC, data_volume DESC LIMIT ?',",
  '  args.concat(args, [limit]),',
  ');',
  '// 出口摘录：field_list 与 description 是长文本，全量回传会把提示词撑爆。',
  'export default rows.map((r) => ({',
  '  resource_name: r.resource_name,',
  '  provider: r.provider,',
  '  region: r.region,',
  '  open_type: r.open_type_desc,',
  '  update_frequency: r.update_frequency,',
  '  data_volume: Number(r.data_volume) || 0,',
  '  field_count: Number(r.field_count) || 0,',
  '  field_list: r.field_list ? String(r.field_list).slice(0, 260) : "",',
  '  description: r.description ? String(r.description).replace(/\\s+/g, " ").trim().slice(0, 180) : "",',
  '}));',
].join('\n');
