// Spike 第三轮：只测 fetch 闸控语义（修正 export 位置）
import variant from "@jitl/quickjs-ng-wasmfile-release-sync";
import { loadQuickJs } from "@sebastianwessel/quickjs";

const { runSandboxed } = await loadQuickJs(variant);
const log = (label, val) =>
  console.log(`\n===== ${label} =====\n` + JSON.stringify(val, null, 2));

// 注意：export default 必须在顶层，不能放进 try/catch
const fetchCode = `
let result;
try {
  const res = await fetch('http://example.com');
  result = { called: true, status: res && res.status };
} catch (e) {
  result = {
    called: false,
    errName: e && e.constructor && e.constructor.name,
    errMsg: String(e && e.message).slice(0, 160),
  };
}
export default result;
`;

const run = async (code, options) => {
  try {
    return await runSandboxed(async ({ evalCode }) => evalCode(code), options);
  } catch (e) {
    return { hostThrow: String(e && e.message) };
  }
};

log(
  "F1 · allowFetch:false 调用 fetch（关键：是否被闸死）",
  await run(fetchCode, { allowFetch: false, allowFs: false, env: {} })
);

log(
  "F2 · allowFetch:true 调用 fetch（对照：闸的语义）",
  await run(fetchCode, { allowFetch: true, allowFs: false, env: {} })
);

console.log("\n===== SPIKE3 DONE =====");