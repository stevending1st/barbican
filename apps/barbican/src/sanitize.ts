/** 出口审计与脱敏（FR-305）：结果行与错误信息落盘前识别并替换敏感信息。
 *  脱敏顺序（PRD 硬性）：身份证 → 手机号 → 邮箱 → 系统路径——先长后专，
 *  避免 18 位身份证被 11 位手机号正则误伤截断（13/14/15 开头的地区码使
 *  身份证前 11 位必然命中 /1[3-9]\d{9}/）。
 *  已知边界：系统路径规则为 Unix 风格（PRD 字面）；Windows 盘符路径不覆盖——
 *  better-sqlite3 错误消息极少含绝对路径，泄露面极小；如需覆盖为 +1 行扩展。
 *  仅脱敏字符串值：数字/布尔/null 替换会破坏 JSON 类型；列键是 schema 元数据非数据行。 */
import type { DbRow } from '@barbican/shared';

/** FR-305 四类模式（PRD 字面规则与替换 token）；数组顺序即脱敏顺序。 */
const SENSITIVE_PATTERNS: { re: RegExp; replacement: string }[] = [
  { re: /\d{17}[\dXx]/g, replacement: '[身份证]' }, // 18 位身份证（先于手机号）
  { re: /1[3-9]\d{9}/g, replacement: '[手机号]' }, // 11 位手机号
  { re: /[\w.]+@[\w.]+/g, replacement: '[邮箱]' }, // 邮箱
  { re: /\/(data|home|etc|var|tmp|usr)\/\S+/g, replacement: '[路径]' }, // 系统路径
];

/** 单段文本脱敏（错误消息与行值共用同一规则）。String.replace 对 /g 正则无 lastIndex 陷阱。 */
export function sanitizeText(text: string): string {
  let out = text;
  for (const { re, replacement } of SENSITIVE_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/** 行级脱敏：逐行逐值，字符串值过 sanitizeText，其余原样透传。 */
export function sanitizeRows(rows: DbRow[]): DbRow[] {
  return rows.map((row) => {
    const out: DbRow = {};
    for (const [key, value] of Object.entries(row)) {
      out[key] = typeof value === 'string' ? sanitizeText(value) : value;
    }
    return out;
  });
}
