// Spike 第二轮：追查实 TEST B 暴露的全局面，核对 PRD 安全声明
// 重点：allowFetch:false 时调用 fetch 是否真被闸死；process/Buffer 能力面
import variant from "@jitl/quickjs-ng-wasmfile-release-sync";
import { loadQuickJs } from "@sebastianwessel/quickjs";

const { runSandboxed } = await loadQuickJs(variant);
const log = (label, val) =>
  console.log(`\n===== ${label} =====\n` + JSON.stringify(val, null, 2));

const base = { allowFetch: false, allowFs: false, env: { dbQuery: () => [] } };
const run = async (code, options = base) => {
  try {
    return await runSandboxed(async ({ evalCode }) => evalCode(code), options);
  } catch (e) {
    return { hostThrow: String(e && e.message) };
  }
};

// E1：allowFetch:false 时，真正调用 fetch 是否被闸死？
log(
  "E1 · allowFetch:false 调用 fetch",
  await run(`
try {
  const res = await fetch('http://example.com');
  export default { called: true, status: res && res.status };
} catch (e) {
  export default { called: false, errName: e && e.constructor && e.constructor.name, errMsg: String(e && e.message).slice(0, 140) };
}
`)
);

// E2：process 能力面（有没有 exit / on / nextTick 等危险方法）
log(
  "E2 · process 能力面",
  await run(`
export default {
  hasExit: typeof process.exit,
  hasOn: typeof process.on,
  hasNextTick: typeof process.nextTick,
  hasCwd: typeof process.cwd,
  cwdValue: typeof process.cwd === 'function' ? (() => { try { return process.cwd(); } catch (e) { return 'ERR:' + e.message; } })() : null,
  processKeys: Object.keys(process),
  envKeys: Object.keys(process.env || {}),
};
`)
);

// E3：Buffer 能力面
log(
  "E3 · Buffer 能力面",
  await run(`
export default {
  type: typeof Buffer,
  hasFrom: typeof Buffer !== 'undefined' ? typeof Buffer.from : null,
  hasAlloc: typeof Buffer !== 'undefined' ? typeof Buffer.alloc : null,
  bufferKeys: typeof Buffer !== 'undefined' ? Object.keys(Buffer).slice(0, 20) : null,
};
`)
);

// E4：env 到底暴露了什么（应只有我注入的 dbQuery）
log(
  "E4 · env 暴露面",
  await run(`
export default { envKeys: Object.keys(env) };
`)
);

// E5：对照组——allowFetch:true 时调用 fetch（确认闸的语义）
log(
  "E5 · allowFetch:true 调用 fetch（对照）",
  await run(
    `
try {
  const res = await fetch('http://example.com');
  export default { called: true, status: res && res.status };
} catch (e) {
  export default { called: false, errName: e && e.constructor && e.constructor.name, errMsg: String(e && e.message).slice(0, 140) };
}
`,
    { allowFetch: true, allowFs: false, env: { dbQuery: () => [] } }
  )
);

console.log("\n===== SPIKE2 DONE =====");