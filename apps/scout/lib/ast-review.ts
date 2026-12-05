/** AST 静态审查（FR-104）：typescript Compiler API 解析生成代码，落盘前拦截危险构造。
 *  拦截项（PRD 验收字面）：
 *  - 标识符：process / require / eval / Function / Buffer / globalThis / fetch / XMLHttpRequest；
 *  - DynamicImport（import('...') 调用形态）；
 *  - ImportDeclaration 仅放行 `import { db } from '@barbican/cap'`（来源与具名导入形态
 *    均须吻合；default / namespace / 副作用 / 别名导入一律拦截）。
 *  扩展拦截（fail-closed 方向，超出 PRD 字面，注明）：带 moduleSpecifier 的 re-export。
 *  审查耗时 < 100ms（ts.createSourceFile 对小代码片段为毫秒级，S6 实测）。
 *  语法非法的代码不在本层拦截（AST 走查可能漏检），由沙箱运行时兜底（SANDBOX_ERROR）。 */
import ts from 'typescript';
import { CAP_MODULE } from '@barbican/shared';

/** FR-104 指定拦截的标识符（PRD 原清单，未增删）。 */
const BLOCKED_IDENTIFIERS = new Set([
  'process',
  'require',
  'eval',
  'Function',
  'Buffer',
  'globalThis',
  'fetch',
  'XMLHttpRequest',
]);

export type ReviewResult = { ok: true } | { ok: false; reason: string };

export function reviewCode(code: string): ReviewResult {
  const sourceFile = ts.createSourceFile('task.ts', code, ts.ScriptTarget.Latest, false);
  let reason: string | null = null;

  const visit = (node: ts.Node): void => {
    if (reason) return; // 已拦截，停止深究（首个原因即最终原因）

    // 1) 危险标识符（成员访问 obj.process 中的 process 同为 Identifier，一并命中）。
    if (ts.isIdentifier(node) && BLOCKED_IDENTIFIERS.has(node.text)) {
      reason = `静态审查拦截：出现危险标识符 '${node.text}'`;
      return;
    }
    // 2) 动态 import('...')。
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      reason = '静态审查拦截：禁止动态 import';
      return;
    }
    // 3) 导入声明：仅放行 import { db } from '@barbican/cap'（形态严格匹配）。
    if (ts.isImportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      const sourceOk = ts.isStringLiteral(spec) && spec.text === CAP_MODULE;
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const namedOk =
        !!bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length === 1 &&
        bindings.elements[0].name.text === 'db' &&
        !bindings.elements[0].propertyName; // 拒绝 import { db as d } / { d as db } 别名
      const noDefault = !clause?.name; // 拒绝 default 导入
      if (!sourceOk || !namedOk || !noDefault) {
        reason = `静态审查拦截：仅允许 import { db } from '${CAP_MODULE}'`;
        return;
      }
    }
    // 4) 扩展：re-export（export ... from '...'）——与导入同质的能力面扩张，fail-closed。
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      reason = '静态审查拦截：禁止 re-export（export ... from）';
      return;
    }

    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);

  return reason ? { ok: false, reason } : { ok: true };
}
