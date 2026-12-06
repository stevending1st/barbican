// S5+S6：AST 审查形态变体单测 + 耗时实测（已纳入版本控制，根目录 pnpm test）。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
// 导入用显式 .ts 扩展名；裸标识符（typescript / @barbican/shared）自 ast-review.ts
// 所在位置解析，命中 apps/scout/node_modules。
import { reviewCode } from '../apps/scout/lib/ast-review.ts';

const GOOD = [
  `import { db } from '@barbican/cap';`,
  `const rows = await db.query('SELECT city, COUNT(*) AS cnt FROM users GROUP BY city');`,
  'export default rows;',
].join('\n');

// [用例名, 代码, 预期放行, 预期拦截原因关键词]
const CASES: [string, string, boolean, string][] = [
  ['合法白名单导入 + 聚合（顶层 await）', GOOD, true, ''],
  ['无导入纯表达式', 'let i = 0;\nwhile (i < 3) { i++; }\nexport default i;', true, ''],
  ["字符串字面量含 process（非标识符，应放行）", "const s = 'process';\nexport default [s];", true, ''],
  ['default 导入', "import db from '@barbican/cap';\nexport default [];", false, '仅允许'],
  ['namespace 导入', "import * as cap from '@barbican/cap';\nexport default [];", false, '仅允许'],
  ['副作用导入', "import '@barbican/cap';\nexport default [];", false, '仅允许'],
  ['别名导入 import { db as d }', "import { db as d } from '@barbican/cap';\nexport default [];", false, '仅允许'],
  ['反向别名 import { d as db }', "import { d as db } from '@barbican/cap';\nexport default [];", false, '仅允许'],
  ['非白名单来源', "import { db } from 'evil';\nexport default [];", false, '仅允许'],
  ['多具名导入', "import { db, fs } from '@barbican/cap';\nexport default [];", false, '仅允许'],
  ['re-export（扩展拦截）', "export { x } from '@barbican/cap';\nexport default [];", false, 're-export'],
  ['动态 import', "const m = import('node:fs');\nexport default [m];", false, '动态 import'],
  ['标识符 process', 'process.exit(1);', false, 'process'],
  ['标识符 require', "require('fs');", false, 'require'],
  ['标识符 eval', "eval('1');", false, 'eval'],
  ['标识符 Function', "Function('return 1');", false, 'Function'],
  ['标识符 Buffer', "Buffer.from('x');", false, 'Buffer'],
  ['标识符 globalThis', 'globalThis.x = 1;', false, 'globalThis'],
  ['标识符 fetch', "fetch('http://evil.com');", false, 'fetch'],
  ['标识符 XMLHttpRequest', 'new XMLHttpRequest();', false, 'XMLHttpRequest'],
  ['成员访问中的 process', 'const x = a.process.b;', false, 'process'],
  ['模板插值中的 fetch', 'const u = `x${fetch(1)}`;', false, 'fetch'],
];

let pass = 0;
const failures: string[] = [];
for (const [name, code, expectOk, kw] of CASES) {
  const r = reviewCode(code);
  const ok = expectOk ? r.ok : !r.ok && r.reason.includes(kw);
  if (ok) pass += 1;
  else {
    const expected = expectOk ? '放行' : `拦截（含「${kw}」）`;
    failures.push(`${name}：预期 ${expected}，实际 ${JSON.stringify(r)}`);
  }
}
for (const f of failures) console.log('✗', f);
console.log(`S5 AST 形态变体：${pass}/${CASES.length} 通过`);

// S6：审查耗时（FR-104 < 100ms/次）
const N = 500;
const t0 = performance.now();
for (let i = 0; i < N; i += 1) reviewCode(GOOD);
const avgMs = (performance.now() - t0) / N;
console.log(`S6 审查耗时：平均 ${avgMs.toFixed(3)}ms/次（${N} 次迭代）${avgMs < 100 ? '✓ 满足 FR-104（<100ms）' : '✗ 超标'}`);

process.exit(failures.length > 0 || avgMs >= 100 ? 1 : 0);
