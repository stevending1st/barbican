/** 不可逆出口处理（FR-307）：HMAC-SHA256 假名化 + k-匿名分组抑制。
 *
 *  信任边界：本模块只在域 3（内网瓮城）运行，外网 LLM 永不接触；盐文件仅内网可读、
 *  不入库、不回传。假名化用带盐 HMAC 而非裸哈希——裸哈希对低熵标识（企业名/邮箱）
 *  可被彩虹表反推，HMAC 在无盐时不可逆。
 *
 *  两级处理：
 *  1. 假名化：命中 SENSITIVE_COLUMN_PATTERNS 的列值 → `ps_<16 hex>`；同一原值恒定同假名
 *     （保留跨记录可关联性），不同盐实例互不相等。
 *  2. k-匿名抑制：若结果含准标识符列（QUASI_IDENTIFIER_COLUMNS）且某分组行数 < k，
 *     整组从结果中移除——防"唯一定位 + 假名"被反推到个体。
 *
 *  边界声明：本处理防"结果侧反推"，不解决受限数据的访问权限问题；授权仍由数据治理决定。
 *  目录元数据（resource_name / provider / region 等）不含个体标识，不参与假名化。
 */
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DbRow } from '@barbican/shared';

/** 假名前缀：便于审计识别，不含原值任何信息。 */
const PSEUDONYM_PREFIX = 'ps_';
/** 假名截位数：16 hex = 64 bit，碰撞概率对演示规模可忽略。 */
const PSEUDONYM_HEX_LENGTH = 16;
/** k-匿名阈值：分组小于该值即抑制。 */
export const DEFAULT_K_ANONYMITY = 5;

/** 需要假名化的列（标识个体/企业）。按列名匹配，大小写不敏感，子串命中。 */
const SENSITIVE_COLUMN_PATTERNS: RegExp[] = [
  /(^|_)(name|enterprise|company|provider_name|contact|person|legal|owner)(_|$)/i,
  /(^|_)(phone|mobile|tel|email|id_card|identity|credit_code|code)(_|$)/i,
  /(移动电话|联系人|企业名称|统一社会信用代码|身份证|法人|负责人)/,
];

/** 准标识符：用于 k-匿名分组（组合后可唯一定位个体）。 */
const QUASI_IDENTIFIER_COLUMNS: RegExp[] = [
  /(^|_)(region|city|district|industry|sector|date|year|month)(_|$)/i,
  /(地区|城市|行业|年份|月份|注册地)/,
];

/** 假名化盐：优先读环境变量指定文件；未配置时进程内随机（重启即换盐，假名不可跨会话关联）。 */
export function loadSalt(saltPath?: string): Buffer {
  if (saltPath) return readFileSync(saltPath);
  return randomBytes(32);
}

/** 单值假名化：HMAC-SHA256(盐, 原值) 取前 16 hex。非字符串值由调用方跳过。 */
export function pseudonymize(value: string, salt: Buffer): string {
  return PSEUDONYM_PREFIX + createHmac('sha256', salt).update(value, 'utf8').digest('hex').slice(0, PSEUDONYM_HEX_LENGTH);
}

/** 公开目录元数据列：资源名/提供方/地区等本身是发布给公众的目录字段，
 *  不是个体标识——即使列名含 name/code 也不得假名化，否则破坏可用性。 */
const PUBLIC_METADATA_COLUMNS = new Set([
  'resource_name', 'provider', 'region', 'open_type_desc', 'data_volume',
  'field_count', 'field_list', 'field_list_cn', 'field_list_split', 'key_fields',
  'source_type', 'data_type', 'open_type', 'update_frequency', 'update_cycle_days',
  'crawl_status', 'description', 'notes', 'resource_id', 'source_code',
  'created_at', 'city', 'seq', 'id',
]);

/** 判断列名是否需假名化。 */
export function isSensitiveColumn(column: string): boolean {
  if (PUBLIC_METADATA_COLUMNS.has(column.toLowerCase())) return false;
  return SENSITIVE_COLUMN_PATTERNS.some((re) => re.test(column));
}

/** 判断列名是否为准标识符。 */
export function isQuasiIdentifier(column: string): boolean {
  return QUASI_IDENTIFIER_COLUMNS.some((re) => re.test(column));
}

export interface PrivacyOptions {
  salt: Buffer;
  k?: number;
  /** true 时禁用假名化（仅 k-匿名），用于测试对照。 */
  disablePseudonym?: boolean;
  /** A1：结果列名 → 原始列名映射（由宿主侧 stmt.columns() 采集）。
   *  没有它，`SELECT name AS n` 就能绕过列名判定，姓名原样出网——列名是可被 guest
   *  任意改写的，只有数据库给的原始列名才可信。 */
  columnOrigins?: Record<string, string>;
  /** A1 值级污点：敏感列出现过的原值。guest 在 JS 层把列改名（`rows.map(r => ({x: r.n}))`）
   *  时列名映射失效，但值不会变——某列值命中此集合，即按敏感列处理。 */
  sensitiveValues?: ReadonlySet<string>;
}

export interface PrivacyResult {
  rows: DbRow[];
  /** 被假名化的列数（审计日志用）。 */
  pseudonymizedColumns: number;
  /** 被 k-匿名抑制的行数。 */
  suppressedRows: number;
}

/** 行级不可逆处理：先假名化，再 k-匿名抑制。 */
export function applyPrivacy(rows: DbRow[], options: PrivacyOptions): PrivacyResult {
  const k = options.k ?? DEFAULT_K_ANONYMITY;
  if (rows.length === 0) {
    return { rows: [], pseudonymizedColumns: 0, suppressedRows: 0 };
  }

  const columns = Object.keys(rows[0]);
  // A1：按原始列名判敏感度。别名 `n` 本身不含任何语义，用它判定必然漏；映射缺失时
  // 退回结果列名（行为与修复前一致，但不会静默放行——A2 已封住表达式变形路径）。
  const originOf = (col: string): string => options.columnOrigins?.[col] ?? col;
  // A1 值级兜底：列名被 JS 层改写时，值仍是敏感列原值。
  const taintedByValue = (col: string): boolean => {
    const known = options.sensitiveValues;
    if (!known || known.size === 0) return false;
    return rows.some((r) => typeof r[col] === 'string' && known.has(r[col] as string));
  };
  const sensitive = columns.filter((c) => isSensitiveColumn(originOf(c)) || taintedByValue(c));
  const quasi = columns.filter((c) => isQuasiIdentifier(originOf(c)));

  // 1) 假名化：命中敏感列的字符串值替换为假名；null 保持（缺值不是标识）。
  const pseudoRows: DbRow[] = options.disablePseudonym
    ? rows
    : rows.map((row) => {
        const out: DbRow = { ...row };
        for (const col of sensitive) {
          const v = out[col];
          if (typeof v === 'string' && v.length > 0) out[col] = pseudonymize(v, options.salt);
        }
        return out;
      });

  // 2) k-匿名：仅当结果含敏感标识列（假名化已生效）时才需要防反推。
  //    纯公开目录元数据（资源名/提供方/地区等）无个体标识，抑制只会损失信息。
  if (sensitive.length === 0 || quasi.length === 0 || k <= 1) {
    return { rows: pseudoRows, pseudonymizedColumns: sensitive.length, suppressedRows: 0 };
  }

  const groupKey = (row: DbRow): string =>
    quasi.map((col) => `${col}=${String(row[col] ?? '')}`).join('|');
  const counts = new Map<string, number>();
  for (const row of pseudoRows) {
    const key = groupKey(row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const kept = pseudoRows.filter((row) => (counts.get(groupKey(row)) ?? 0) >= k);

  return {
    rows: kept,
    pseudonymizedColumns: sensitive.length,
    suppressedRows: pseudoRows.length - kept.length,
  };
}
