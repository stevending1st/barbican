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
    }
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
