// 流水线段 4：函数准入检查单测（已纳入版本控制，根目录 pnpm test）。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
// 前置：@barbican/shared 需先 build（根 build 脚本已包含）。
import { admitFunction, deriveDeterminism, hashArtifact } from '../apps/barbican/src/admission.ts';
import { PIPELINE_LIMITS, type FunctionManifest } from '@barbican/shared';

const GOOD_CODE = [
  `import { db } from '@barbican/cap';`,
  `const rows = await db.query('SELECT 1 AS n');`,
  'export default rows;',
].join('\n');

const manifest = (patch: Partial<FunctionManifest> = {}): FunctionManifest => ({
  name: 'demo-fn',
  version: '1.0.0',
  summary: '演示函数，返回一行计数',
  specId: 'spec-demo',
  inputs: [{ name: 'id', type: 'string', required: true, description: '对象标识' }],
  outputSchema: [{ name: 'n', type: 'number', description: '计数' }],
  outputShape: 'array',
  limits: { maxMemoryBytes: 8 * 1024 * 1024, maxExecMs: 3000, maxResultRows: 100 },
  caveats: ['仅覆盖演示数据范围'],
  ...patch,
});

/** 取指定检查项的结果，便于断言具体是哪一道闸拦下的。 */
const checkOf = (result: ReturnType<typeof admitFunction>, id: string) =>
  result.checks.find((c) => c.id === id);

// [用例名, 代码, 清单补丁, 预期通过, 预期失败项 id]
const CASES: [string, string, Partial<FunctionManifest>, boolean, string][] = [
  ['合法制品（白名单导入 + 聚合）', GOOD_CODE, {}, true, ''],
  ['纯表达式无导入', 'let i = 0;\ni += 1;\nexport default i;', {}, true, ''],
  ['标识符 require', "require('fs');\nexport default [];", {}, false, 'forbidden-globals'],
  ['标识符 process', 'process.exit(1);', {}, false, 'forbidden-globals'],
  ['动态 import', "const m = import('node:fs');\nexport default [m];", {}, false, 'dynamic-import'],
  ['非白名单来源', "import { db } from 'evil';\nexport default [];", {}, false, 'import-surface'],
  ['re-export', "export { x } from '@barbican/cap';\nexport default [];", {}, false, 're-export'],
  ['缺少 export default', 'const x = 1;', {}, false, 'default-export'],
  ['时钟 Date.now', 'const t = Date.now();\nexport default [t];', {}, false, 'determinism'],
  ['时钟 new Date', 'const t = new Date();\nexport default [t];', {}, false, 'determinism'],
  ['随机 Math.random', 'const t = Math.random();\nexport default [t];', {}, false, 'determinism'],
  ['定时器 setTimeout', 'setTimeout(() => {}, 1);\nexport default [];', {}, false, 'determinism'],
  ['语法错误', 'export default [;', {}, false, 'syntax'],
  ['清单缺 summary', GOOD_CODE, { summary: '  ' }, false, 'manifest'],
  ['清单缺边界声明', GOOD_CODE, { caveats: [] }, false, 'manifest'],
  ['清单缺输出 schema', GOOD_CODE, { outputSchema: [] }, false, 'manifest'],
  ['参数类型非法', GOOD_CODE, { inputs: [{ name: 'x', type: 'object' as never, required: true, description: '' }] }, false, 'manifest'],
  [
    '资源上限超策略',
    GOOD_CODE,
    { limits: { maxMemoryBytes: 1024, maxExecMs: 3000, maxResultRows: PIPELINE_LIMITS.maxResultRows + 1 } },
    false,
    'limits',
  ],
];

let pass = 0;
const failures: string[] = [];

for (const [name, code, patch, expectOk, expectFailedId] of CASES) {
  const result = admitFunction({ code, manifest: manifest(patch) });
  let ok = result.passed === expectOk;
  if (ok && !expectOk) {
    // 不仅要不通过，还要拦在对的那道闸——否则规则错位也能「看起来对」。
    ok = checkOf(result, expectFailedId)?.passed === false;
  }
  if (ok) pass += 1;
  else {
    const detail = result.checks.map((c) => `${c.id}=${c.passed ? 'ok' : 'FAIL'}`).join(' ');
    failures.push(`${name}：预期 ${expectOk ? '通过' : `在 ${expectFailedId} 拦截`}，实际 passed=${result.passed}（${detail}）`);
  }
}

// 体积超限单独构造：注释撑到上限之外，语法仍然合法。
const oversize = 'export default [];\n// ' + 'x'.repeat(PIPELINE_LIMITS.maxArtifactBytes + 100);
const oversizeResult = admitFunction({ code: oversize, manifest: manifest() });
if (!oversizeResult.passed && oversizeResult.checks.length === 1 && oversizeResult.checks[0].id === 'size') pass += 1;
else failures.push(`体积超限：预期仅返回 size 一项失败，实际 ${JSON.stringify(oversizeResult.checks)}`);

// 哈希：内容相同则相同，改一个字符则不同（远程证明锚点必须稳定）。
const h1 = hashArtifact(GOOD_CODE);
const h2 = hashArtifact(GOOD_CODE);
const h3 = hashArtifact(GOOD_CODE + ' ');
if (h1 === h2 && h1 !== h3 && h1.startsWith('sha256:')) pass += 1;
else failures.push(`哈希不稳定：${h1} / ${h2} / ${h3}`);

// 确定性推导：合法代码应判定为 pure；带随机的不是。
const detGood = deriveDeterminism(GOOD_CODE);
const detBad = deriveDeterminism('export default [Math.random()];');
if (detGood.pure && detGood.noClock && detGood.noRandom && !detBad.pure) pass += 1;
else failures.push(`确定性推导错误：${JSON.stringify({ detGood, detBad })}`);

const total = CASES.length + 3;
for (const f of failures) console.log('✗', f);
console.log(`段 4 准入检查：${pass}/${total} 通过`);

process.exit(failures.length > 0 ? 1 : 0);
