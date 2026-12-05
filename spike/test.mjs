// Barbican 技术选型 spike
// 核心问题：nodeModules 里导入的 @barbican/cap 能否访问 env 宿主函数？（定 A/B）
// 顺带验证：全局暴露面、executionTimeout 熔断、跨任务状态隔离
// 说明：宿主侧用 mock 函数模拟 better-sqlite3，聚焦桥接机制本身
import variant from "@jitl/quickjs-ng-wasmfile-release-sync";
import { loadQuickJs } from "@sebastianwessel/quickjs";

const { runSandboxed } = await loadQuickJs(variant);

const log = (label, val) =>
  console.log(`\n===== ${label} =====\n` + JSON.stringify(val, null, 2));

// ---- mock 宿主侧（模拟 better-sqlite3 只读查询）----
const HOST_ROWS = [
  { city: "北京", cnt: 42 },
  { city: "上海", cnt: 37 },
];
const hostCalls = [];
const makeDbQuery = () => (sql, params) => {
  hostCalls.push({ sql, params: params ?? null });
  return HOST_ROWS;
};

const baseOptions = () => ({
  allowFetch: false,
  allowFs: false,
  env: { dbQuery: makeDbQuery() },
});

// ---- TEST A0：顶层代码（不经 nodeModules）能否直接调 env.dbQuery？----
try {
  const code = `
const rows = await env.dbQuery('SELECT 1');
export default rows;
`;
  const r = await runSandboxed(async ({ evalCode }) => evalCode(code), baseOptions());
  log("TEST A0 · 顶层直接调 env.dbQuery（env 桥本身是否可用）", r);
} catch (e) {
  log("TEST A0 · 抛异常", { message: String(e && e.message) });
}

// ---- TEST A：nodeModules 能力模块 + import { db }（核心 A/B 判定）----
hostCalls.length = 0;
try {
  const options = {
    ...baseOptions(),
    nodeModules: {
      "@barbican/cap": {
        "index.js": `
export const db = {
  query: (sql, params) => env.dbQuery(sql, params),
};
`,
      },
    },
  };
  const code = `
import { db } from '@barbican/cap';
const rows = await db.query('SELECT city, COUNT(*) AS cnt FROM users GROUP BY city');
export default rows;
`;
  const r = await runSandboxed(async ({ evalCode }) => evalCode(code), options);
  log("TEST A · import { db } from '@barbican/cap' → db.query（A 方案判定）", r);
  console.log("宿主侧实际收到的调用:", JSON.stringify(hostCalls));
} catch (e) {
  log("TEST A · 抛异常", { message: String(e && e.message) });
}

// ---- TEST B：全局暴露面（process/env/Buffer/require/fetch 等是否定义）----
try {
  const code = `
const out = {
  process: typeof process,
  env: typeof env,
  globalThis: typeof globalThis,
  Buffer: typeof Buffer,
  require: typeof require,
  fetch: typeof fetch,
  XMLHttpRequest: typeof XMLHttpRequest,
  console: typeof console,
};
if (typeof process !== 'undefined') {
  out.processEnvType = typeof process.env;
  out.processKeys = Object.keys(process).slice(0, 20);
}
export default out;
`;
  const r = await runSandboxed(async ({ evalCode }) => evalCode(code), baseOptions());
  log("TEST B · 全局暴露面（typeof）", r);
} catch (e) {
  log("TEST B · 抛异常", { message: String(e && e.message) });
}

// ---- TEST C：executionTimeout 熔断死循环 ----
try {
  const code = `
let i = 0;
while (true) { i++; }
export default i;
`;
  const options = { ...baseOptions(), executionTimeout: 500 };
  const t0 = Date.now();
  const r = await runSandboxed(async ({ evalCode }) => evalCode(code), options);
  log("TEST C · executionTimeout=500ms 熔断死循环", {
    elapsedMs: Date.now() - t0,
    result: r,
  });
} catch (e) {
  log("TEST C · 抛异常", { message: String(e && e.message) });
}

// ---- TEST D：跨任务状态隔离（task2 不应看到 task1 写的全局）----
try {
  const code1 = `
globalThis.LEAKED = 'from-task-1';
export default 'task1 done';
`;
  const code2 = `
export default { leaked: typeof globalThis.LEAKED };
`;
  const options = baseOptions();
  await runSandboxed(async ({ evalCode }) => evalCode(code1), options);
  const r = await runSandboxed(async ({ evalCode }) => evalCode(code2), options);
  log("TEST D · 跨任务隔离（task2 期望 leaked=undefined）", r);
} catch (e) {
  log("TEST D · 抛异常", { message: String(e && e.message) });
}

console.log("\n===== SPIKE DONE =====");