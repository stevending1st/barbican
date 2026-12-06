/** 执行期契约校验：把「清单上写的」与「实际跑的」对上。
 *
 *  为什么必须在执行期校验，而不是只靠提示词约束或人工审查：
 *  准入检查器看的是代码语法与导入面，它能证明「这段代码不会越界」，但证明不了
 *  「这段代码算的是清单里说的事」。规格（outputSchema / inputs）与代码之间此前只有
 *  一句提示词约束，模型可以生成完全合规却不按规格算的制品——审阅者审的是规格，跑的
 *  是代码，两者一旦分叉，所有下游结论都失去了可归责性。
 *
 *  两条判断原则：
 *  1. 失败即拒，不做静默修正。类型不符不转字符串、未声明参数不忽略——调用方看到的
 *     报错必须与它写的东西对得上，否则它会以为过滤条件生效了。
 *  2. 结果列必须与 outputSchema 精确相等。多出来的列是审查者没看过就出网的数据；
 *     少了的列是契约承诺了却没交付。两个方向都不能放过。
 *
 *  本文件纯函数、无副作用，域 3 执行侧与测试共用。 */
import type { ExportSignature, ParamSpec, SchemaField } from './pipeline.js';

export interface ContractIssue {
  /** 涉及的字段名；与具体字段无关时为路径描述（如 rows[0]）。 */
  field: string;
  reason: string;
}

/** 参数名校验：禁止原型链相关键名，避免入参经序列化/合并时污染宿主对象。 */
const PARAM_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const UNSAFE_PARAM_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export interface ParamValidation {
  ok: boolean;
  issues: ContractIssue[];
}

/** 约束关键词的上限：声明位本身也是输入（清单由模型/人填写），不能让它无限膨胀。 */
const MAX_ENUM_SIZE = 20;
const MAX_STRING_LENGTH = 4096;

/** 值是否满足声明的参数类型。null/undefined 不在此判定（由必填性单独处理）。 */
function matchesParamType(type: ParamSpec['type'], value: unknown): boolean {
  switch (type) {
    case 'number':
      // NaN / Infinity 无法 JSON 表达，也不可能与其他系统交换，按不符处理。
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return false;
  }
}

/** 按码点计长：中文按 1 个字符算，避免 `[...s].length` 与 `s.length` 的差异把中文参数
 *  的限制放宽或收紧一倍——长度限制是对人的承诺，口径必须写死。 */
function codePointLength(s: string): number {
  return [...s].length;
}

/** 把约束压成一句可读文本，用于错误消息与提示词。无约束时返回空串。 */
export function describeParamConstraints(spec: ParamSpec): string {
  const parts: string[] = [];
  if (spec.enum && spec.enum.length > 0) {
    const shown = spec.enum.slice(0, 6).map((v) => String(v));
    parts.push(`取值范围 ${shown.join(' / ')}${spec.enum.length > shown.length ? ` 等 ${spec.enum.length} 项` : ''}`);
  }
  if (spec.type === 'number') {
    if (spec.integer) parts.push('必须为整数');
    if (spec.minimum !== undefined && spec.maximum !== undefined) parts.push(`${spec.minimum} ~ ${spec.maximum}`);
    else if (spec.minimum !== undefined) parts.push(`不小于 ${spec.minimum}`);
    else if (spec.maximum !== undefined) parts.push(`不大于 ${spec.maximum}`);
  }
  if (spec.type === 'string' && spec.maxLength !== undefined) parts.push(`长度不超过 ${spec.maxLength}`);
  return parts.join('；');
}

/** 校验**声明本身**是否自洽（不是校验入参值）。
 *
 *  为什么需要这一层：约束与类型错配时（给 string 写 minimum、给 boolean 写 enum），执行期
 *  的值检查永远不会命中，于是清单写着「≤20」而实际毫无约束——这种「看起来有约束」的失效
 *  比不写约束更危险，因为它会让审阅者停止怀疑。所以清单自相矛盾必须在准入期就拒掉，
 *  不能留到执行期静默忽略。 */
export function checkParamSpecs(inputs: readonly ParamSpec[]): ContractIssue[] {
  const issues: ContractIssue[] = [];
  const seen = new Set<string>();
  for (const spec of inputs) {
    const field = spec.name || '(无名参数)';
    if (!spec.name || !PARAM_NAME_RE.test(spec.name) || UNSAFE_PARAM_NAMES.has(spec.name)) {
      issues.push({ field, reason: '参数名不合法' });
    }
    if (seen.has(spec.name)) issues.push({ field, reason: '参数名重复' });
    seen.add(spec.name);

    const isNumber = spec.type === 'number';
    const isString = spec.type === 'string';
    if (!isNumber && !isString && spec.type !== 'boolean') {
      issues.push({ field, reason: `类型非法：${spec.type}` });
      continue;
    }

    for (const key of ['minimum', 'maximum'] as const) {
      const v = spec[key];
      if (v === undefined) continue;
      if (!isNumber) issues.push({ field, reason: `${key} 只能用于 number 参数` });
      else if (typeof v !== 'number' || !Number.isFinite(v)) issues.push({ field, reason: `${key} 必须是有限数` });
    }
    if (spec.minimum !== undefined && spec.maximum !== undefined && spec.minimum > spec.maximum) {
      issues.push({ field, reason: `minimum(${spec.minimum}) 大于 maximum(${spec.maximum})` });
    }
    if (spec.integer !== undefined && !isNumber) {
      issues.push({ field, reason: 'integer 只能用于 number 参数' });
    }
    if (spec.maxLength !== undefined) {
      if (!isString) issues.push({ field, reason: 'maxLength 只能用于 string 参数' });
      else if (!Number.isInteger(spec.maxLength) || spec.maxLength <= 0 || spec.maxLength > MAX_STRING_LENGTH) {
        issues.push({ field, reason: `maxLength 须为 1~${MAX_STRING_LENGTH} 的整数` });
      }
    }
    if (spec.enum !== undefined) {
      if (!Array.isArray(spec.enum) || spec.enum.length === 0) {
        issues.push({ field, reason: 'enum 须为非空数组' });
      } else if (spec.enum.length > MAX_ENUM_SIZE) {
        issues.push({ field, reason: `enum 至多 ${MAX_ENUM_SIZE} 项` });
      } else if (spec.type === 'boolean') {
        issues.push({ field, reason: 'enum 不用于 boolean 参数（本就没有第三态）' });
      } else {
        const expected = spec.type;
        const bad = spec.enum.find((v) => (expected === 'number' ? !matchesParamType('number', v) : typeof v !== 'string'));
        if (bad !== undefined) issues.push({ field, reason: `enum 项 ${String(bad)} 与类型 ${spec.type} 不符` });
        else if (new Set(spec.enum.map((v) => String(v))).size !== spec.enum.length) {
          issues.push({ field, reason: 'enum 存在重复项' });
        }
      }
    }
  }
  return issues;
}

/** 值是否落在声明的约束内。返回 null 表示通过。 */
function checkValueConstraints(spec: ParamSpec, value: unknown): string | null {
  if (spec.enum && spec.enum.length > 0) {
    // 严格相等：不因 `1` 与 `'1'` 相似就放行——枚举的意义是封闭，不是模糊匹配。
    if (!spec.enum.some((allowed) => allowed === value)) {
      return `取值不在允许集合内（${describeParamConstraints(spec)}）`;
    }
  }
  if (typeof value === 'number') {
    if (spec.integer && !Number.isInteger(value)) return `要求整数，收到 ${value}`;
    if (spec.minimum !== undefined && value < spec.minimum) return `小于下界 ${spec.minimum}`;
    if (spec.maximum !== undefined && value > spec.maximum) return `大于上界 ${spec.maximum}`;
  }
  if (typeof value === 'string' && spec.maxLength !== undefined) {
    const len = codePointLength(value);
    if (len > spec.maxLength) return `长度 ${len} 超过上限 ${spec.maxLength}`;
  }
  return null;
}

/** 按契约校验入参。返回问题清单而非抛错：调用方需要看到全部不符项，一次改完。 */
export function validateParams(inputs: readonly ParamSpec[], params: unknown): ParamValidation {
  const issues: ContractIssue[] = [];
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    return { ok: false, issues: [{ field: 'params', reason: '入参必须是对象' }] };
  }
  const given = params as Record<string, unknown>;

  for (const key of Object.keys(given)) {
    if (UNSAFE_PARAM_NAMES.has(key) || !PARAM_NAME_RE.test(key)) {
      issues.push({ field: key, reason: '参数名不合法' });
    }
  }

  const declared = new Set(inputs.map((p) => p.name));
  for (const spec of inputs) {
    const raw = given[spec.name];
    // null 视同未提供：JSON 客户端常用 null 表示「这一项不带」，与缺省语义一致。
    const provided = raw !== undefined && raw !== null;
    if (!provided) {
      if (spec.required) issues.push({ field: spec.name, reason: `缺少必填参数（${spec.type}）` });
      continue;
    }
    if (!matchesParamType(spec.type, raw)) {
      const actual = Array.isArray(raw) ? 'array' : typeof raw;
      issues.push({ field: spec.name, reason: `类型不符：期望 ${spec.type}，收到 ${actual}` });
      continue;
    }
    // 形态对了才查取值：类型都不符时报「超过上限」会误导调用方去调数字，
    // 而它真正的问题是给了一个字符串。
    const violation = checkValueConstraints(spec, raw);
    if (violation) issues.push({ field: spec.name, reason: violation });
  }

  // 未声明的参数一律拒绝：静默忽略会让调用方的拼写错误表现为「过滤生效但结果不对」，
  // 这种错误在数据结论上几乎无法被察觉，比直接报错危险得多。
  for (const key of Object.keys(given)) {
    if (!declared.has(key) && !UNSAFE_PARAM_NAMES.has(key) && PARAM_NAME_RE.test(key)) {
      issues.push({ field: key, reason: '未在契约中声明的参数' });
    }
  }

  return { ok: issues.length === 0, issues };
}

/** 结果列类型 → 声明类型的归一。未识别的类型不做强制（返回 null 表示「跳过检查」），
 *  因为类型词表属于规格编写范畴，执行侧不该替它猜。 */
function normalizeFieldType(type: string): ParamSpec['type'] | null {
  const t = type.trim().toLowerCase();
  if (t === 'number' || t === 'integer' || t === 'float' || t === 'int') return 'number';
  if (t === 'string' || t === 'text') return 'string';
  if (t === 'boolean' || t === 'bool') return 'boolean';
  return null;
}

export interface OutputValidation {
  ok: boolean;
  issues: ContractIssue[];
  /** 契约申报的列（顺序即契约顺序）。 */
  declared: string[];
  /** 实际返回但未申报的列。 */
  undeclared: string[];
  /** 申报了但未返回的列。 */
  missing: string[];
  /** 是否真的核对了列名：空结果没有列可比，此时 columnsVerified=false。
   *  不能把「没核对」当成「核对通过」——这是本类系统最典型的假阳性来源。 */
  columnsVerified: boolean;
  checkedRows: number;
}

const MAX_ISSUES = 8;

/** 按 outputSchema 校验结果。rows 必须是沙箱返回的原始行（脱敏前），
 *  否则假名化后的字符串会让声明的 number 列全部「类型不符」。 */
export function validateOutput(
  schema: readonly SchemaField[],
  rows: unknown,
  shape: ExportSignature['outputShape'] = 'array',
): OutputValidation {
  const declared = schema.map((f) => f.name);
  const base: OutputValidation = {
    ok: false,
    issues: [],
    declared,
    undeclared: [],
    missing: [],
    columnsVerified: false,
    checkedRows: 0,
  };

  if (shape !== 'array') {
    // 当前执行侧只认 rows 数组（沙箱出口契约），契约写 object/scalar 就跑不通。
    // 与其在运行时猜它想返回什么，不如在这里说清楚。
    return { ...base, issues: [{ field: 'outputShape', reason: `执行侧仅支持 array，契约声明 ${shape}` }] };
  }
  if (!Array.isArray(rows)) {
    return { ...base, issues: [{ field: 'rows', reason: '结果不是数组' }] };
  }
  if (rows.length === 0) {
    // 空结果无可比对：放行，但把「未核对」如实标出，由调用方决定要不要当回事。
    return { ...base, ok: true };
  }

  const issues: ContractIssue[] = [];
  const push = (issue: ContractIssue): void => {
    if (issues.length < MAX_ISSUES) issues.push(issue);
  };
  const declaredSet = new Set(declared);
  const seen = new Set<string>();
  const undeclared = new Set<string>();
  const missing = new Set<string>();
  let rowsWithKeys = 0;

  rows.forEach((row, index) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      push({ field: `rows[${index}]`, reason: '结果行不是对象' });
      return;
    }
    rowsWithKeys += 1;
    const obj = row as Record<string, unknown>;
    const keys = Object.keys(obj);
    for (const k of keys) {
      seen.add(k);
      if (!declaredSet.has(k)) undeclared.add(k);
    }
    for (const field of schema) {
      if (!keys.includes(field.name)) {
        missing.add(field.name);
        continue;
      }
      const value = obj[field.name];
      if (value === null || value === undefined) continue; // 空值不判类型
      const expected = normalizeFieldType(field.type);
      if (!expected) continue;
      if (!matchesParamType(expected, value)) {
        push({ field: field.name, reason: `第 ${index + 1} 行列类型不符：期望 ${field.type}，收到 ${typeof value}` });
      }
    }
  });

  if (missing.size > 0) {
    push({ field: [...missing].join(','), reason: '契约申报的列未出现在结果中' });
  }
  if (undeclared.size > 0) {
    push({ field: [...undeclared].join(','), reason: '结果包含未申报的列' });
  }

  return {
    ok: issues.length === 0,
    issues,
    declared,
    undeclared: [...undeclared],
    missing: [...missing],
    columnsVerified: rowsWithKeys > 0,
    checkedRows: rows.length,
  };
}

/** 把问题清单压成一句话，供错误消息使用（对外不泄露实现细节）。 */
export function formatIssues(issues: readonly ContractIssue[], limit = 4): string {
  const head = issues.slice(0, limit).map((i) => `${i.field}：${i.reason}`).join('；');
  const rest = issues.length > limit ? `；等 ${issues.length} 项` : '';
  return `${head}${rest}`;
}
