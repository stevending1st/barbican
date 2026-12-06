/** 函数准入检查（流水线段 4）：制品进注册表之前必须通过。
 *
 *  与斥候侧 `ast-review.ts` 的分工要说清，否则会变成两套互相漂移的规则：
 *   - 斥候侧审查 = **投递前**的快速闸，目标是「危险代码不出门」；
 *   - 本模块 = **注册前**的完整准入，目标是「这份制品够不够格被托管」，
 *     除危险构造外还要判确定性与清单自洽——因为进了注册表的函数会被反复调用，
 *     一次不确定性就会变成一种无法复算的结果。
 *  两处共用 shared 的 FORBIDDEN_GLOBALS，清单只有一份。
 *
 *  为什么必须卡确定性：函数要跑在受保护环境里对外服务，调用方拿到的结论必须
 *  可复算。带时钟、随机数、定时器的函数，同一输入两次调用可能给不同答案，
 *  既无法审计也无法追责——这是准入的硬门槛，不是风格建议。 */
import { createHash } from 'node:crypto';
import ts from 'typescript';
import {
  FORBIDDEN_GLOBALS,
  NONDETERMINISTIC_GLOBALS,
  PIPELINE_LIMITS,
  SIDE_EFFECT_APIS,
  CAP_MODULE,
  checkParamSpecs,
  type AdmissionCheck,
  type AdmissionResult,
  type FunctionManifest,
} from '@barbican/shared';

export interface AdmissionInput {
  code: string;
  manifest: FunctionManifest;
}

/** 能力模块允许被导入的导出名（白名单，顺序即报错文案顺序）。 */
const ALLOWED_CAP_EXPORTS = new Set(['db', 'params']);

/** 制品内容哈希：`sha256:<hex>`。这是未来硬件 TEE 远程证明的锚点——
 *  调用方用它校验 enclave 内跑的确实是注册过的那份代码。 */
export function hashArtifact(code: string): string {
  return `sha256:${createHash('sha256').update(code, 'utf8').digest('hex')}`;
}

/** 清单自洽性：字段缺失或类型非法即拒绝，避免注册出「没有契约的函数」。 */
function checkManifest(manifest: FunctionManifest): AdmissionCheck {
  const problems: string[] = [];
  if (!manifest.name?.trim()) problems.push('name 为空');
  if (!manifest.version?.trim()) problems.push('version 为空');
  if (!manifest.summary?.trim()) problems.push('summary 为空（要有能读懂的一句话说明）');
  if (!manifest.specId?.trim()) problems.push('specId 为空（制品必须可回溯到算法规格）');
  if (!Array.isArray(manifest.inputs)) problems.push('inputs 不是数组');
  if (!Array.isArray(manifest.outputSchema) || manifest.outputSchema.length === 0) {
    problems.push('outputSchema 为空（调用方无法知道会拿到什么）');
  }
  if (!Array.isArray(manifest.caveats) || manifest.caveats.length === 0) {
    problems.push('caveats 为空（边界声明必须随制品携带）');
  }
  for (const p of manifest.inputs ?? []) {
    if (!p.name?.trim()) problems.push('存在无名参数');
    if (!['string', 'number', 'boolean'].includes(p.type)) problems.push(`参数 ${p.name} 类型非法：${p.type}`);
  }
  // 约束自洽性：`minimum > maximum`、给 string 写 minimum、重复参数名——
  // 这些问题在执行期表现为「约束不生效」，而清单看上去是有约束的，比没写更误导人。
  for (const issue of checkParamSpecs(manifest.inputs ?? [])) {
    problems.push(`参数 ${issue.field}：${issue.reason}`);
  }
  return {
    id: 'manifest',
    passed: problems.length === 0,
    detail: problems.length === 0 ? '清单完整' : problems.join('；'),
  };
}

/** 资源上限不得超过策略：注册时自报的限额不能比平台允许的更宽。 */
function checkLimits(manifest: FunctionManifest): AdmissionCheck {
  const l = manifest.limits;
  const problems: string[] = [];
  if (!l) {
    return { id: 'limits', passed: false, detail: '未声明资源上限' };
  }
  if (l.maxMemoryBytes > PIPELINE_LIMITS.maxMemoryBytes) {
    problems.push(`内存上限 ${l.maxMemoryBytes} 超过策略 ${PIPELINE_LIMITS.maxMemoryBytes}`);
  }
  if (l.maxExecMs > PIPELINE_LIMITS.maxExecMs) {
    problems.push(`执行上限 ${l.maxExecMs}ms 超过策略 ${PIPELINE_LIMITS.maxExecMs}ms`);
  }
  if (l.maxResultRows > PIPELINE_LIMITS.maxResultRows) {
    problems.push(`返回行数上限 ${l.maxResultRows} 超过策略 ${PIPELINE_LIMITS.maxResultRows}`);
  }
  return { id: 'limits', passed: problems.length === 0, detail: problems.length === 0 ? '资源上限在策略内' : problems.join('；') };
}

/** AST 走查：一次性收集所有违规，而不是命中就返回——审查报告要能让人一次改完。 */
function inspectSource(code: string): {
  checks: AdmissionCheck[];
  determinism: { noClock: boolean; noRandom: boolean; noTimer: boolean };
  syntaxOk: boolean;
} {
  const forbiddenHits = new Set<string>();
  const nondetHits = new Set<string>();
  const sideEffectHits = new Set<string>();
  const importProblems: string[] = [];
  let dynamicImport = false;
  let reExport = false;
  let hasDefaultExport = false;

  const sourceFile = ts.createSourceFile('artifact.ts', code, ts.ScriptTarget.Latest, true);

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      if (FORBIDDEN_GLOBALS.includes(node.text)) forbiddenHits.add(node.text);
      if (NONDETERMINISTIC_GLOBALS.includes(node.text)) nondetHits.add(node.text);
      if (SIDE_EFFECT_APIS.includes(node.text)) sideEffectHits.add(node.text);
    }
    // Math.random 需要单独认：Math 本身无害，random 才是非确定源。
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Math' &&
      node.name.text === 'random'
    ) {
      nondetHits.add('Math.random');
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      dynamicImport = true;
    }
    if (ts.isImportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      const sourceOk = ts.isStringLiteral(spec) && spec.text === CAP_MODULE;
      const bindings = node.importClause?.namedBindings;
      // 能力面白名单：db（取数）与 params（入参）。params 是输入不是能力，
      // 但它与 db 同属宿主注入面，必须一起受白名单约束——否则任何名字都能被注入。
      const namedOk =
        !!bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length > 0 &&
        bindings.elements.every((el) => ALLOWED_CAP_EXPORTS.has(el.name.text) && !el.propertyName);
      const noDefault = !node.importClause?.name;
      if (!sourceOk || !namedOk || !noDefault) {
        importProblems.push(`仅允许 import { ${[...ALLOWED_CAP_EXPORTS].join(', ')} } from '${CAP_MODULE}'`);
      }
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      reExport = true;
    }
    if (ts.isExportAssignment(node) && !node.isExportEquals) {
      hasDefaultExport = true;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);

  // 语法错误用 transpileModule 判定：createSourceFile 容错解析后不会抛，
  // 而语法不合法的制品不该进注册表（沙箱兜底只适合演示，不适合托管）。
  const diagnostics = ts.transpileModule(code, {
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).diagnostics ?? [];
  const syntaxErrors = diagnostics.filter((d) => d.category === ts.DiagnosticCategory.Error);
  const syntaxOk = syntaxErrors.length === 0;

  const checks: AdmissionCheck[] = [
    { id: 'syntax', passed: syntaxOk, detail: syntaxOk ? '语法可解析' : `语法错误 ${syntaxErrors.length} 处：${ts.flattenDiagnosticMessageText(syntaxErrors[0].messageText, ' ')}` },
    { id: 'forbidden-globals', passed: forbiddenHits.size === 0, detail: forbiddenHits.size === 0 ? '未出现越界全局' : `出现越界全局：${[...forbiddenHits].join(', ')}` },
    { id: 'dynamic-import', passed: !dynamicImport, detail: dynamicImport ? '禁止动态 import' : '未使用动态 import' },
    { id: 'import-surface', passed: importProblems.length === 0, detail: importProblems.length === 0 ? '导入面符合白名单' : [...new Set(importProblems)].join('；') },
    { id: 're-export', passed: !reExport, detail: reExport ? '禁止 re-export（能力面扩张）' : '未出现 re-export' },
    { id: 'default-export', passed: hasDefaultExport, detail: hasDefaultExport ? '存在 export default' : '缺少 export default（制品必须有单一出口）' },
    {
      id: 'determinism',
      passed: nondetHits.size === 0 && sideEffectHits.size === 0,
      detail:
        nondetHits.size === 0 && sideEffectHits.size === 0
          ? '无时钟、无随机、无定时器'
          : `出现非确定来源：${[...nondetHits, ...sideEffectHits].join(', ')}`,
    },
  ];

  return {
    checks,
    determinism: {
      noClock: !nondetHits.has('Date') && !nondetHits.has('performance'),
      noRandom: !nondetHits.has('Math.random') && !nondetHits.has('randomUUID') && !nondetHits.has('getRandomValues'),
      noTimer: sideEffectHits.size === 0,
    },
    syntaxOk,
  };
}

/** 准入主入口。返回完整检查清单，即使不通过也把每条结果带回去——
 *  拒绝理由要能被生成侧直接用于修正，而不是只给一句「不通过」。 */
export function admitFunction(input: AdmissionInput): AdmissionResult {
  const sizeCheck: AdmissionCheck = {
    id: 'size',
    passed: Buffer.byteLength(input.code, 'utf8') <= PIPELINE_LIMITS.maxArtifactBytes,
    detail:
      Buffer.byteLength(input.code, 'utf8') <= PIPELINE_LIMITS.maxArtifactBytes
        ? `体积 ${Buffer.byteLength(input.code, 'utf8')} 字节在限内`
        : `体积 ${Buffer.byteLength(input.code, 'utf8')} 字节超过上限 ${PIPELINE_LIMITS.maxArtifactBytes}`,
  };

  const inspected = inspectSource(input.code);
  const checks: AdmissionCheck[] = [sizeCheck, ...inspected.checks, checkManifest(input.manifest), checkLimits(input.manifest)];

  // 体积超限时不再解析：超大输入交给 AST 走查没有意义，也避免被用来打慢解析器。
  if (!sizeCheck.passed) {
    return { passed: false, checks: [sizeCheck], checkedAt: new Date().toISOString() };
  }

  return {
    passed: checks.every((c) => c.passed),
    checks,
    checkedAt: new Date().toISOString(),
  };
}

/** 由代码静态事实推出确定性声明。宁可标 false 也不替代码担保。 */
export function deriveDeterminism(code: string): {
  pure: boolean;
  noClock: boolean;
  noRandom: boolean;
  noNetwork: boolean;
  noFs: boolean;
  noTimer: boolean;
} {
  const { determinism, checks } = inspectSource(code);
  const forbiddenOk = checks.find((c) => c.id === 'forbidden-globals')?.passed ?? false;
  return {
    pure: forbiddenOk && determinism.noClock && determinism.noRandom && determinism.noTimer,
    noClock: determinism.noClock,
    noRandom: determinism.noRandom,
    // 网络与文件系统由沙箱运行时不提供能力，加上静态无危险全局即可声明。
    noNetwork: forbiddenOk,
    noFs: forbiddenOk,
    noTimer: determinism.noTimer,
  };
}
