// 瓮城骨架（域 3 · 可信执行）：占位进程，启动即退出（冒烟用）。
// M2 落地：QuickJS-WASM 沙箱（FR-301）+ 能力注入（FR-302）+ 超时熔断（FR-303）+ 结果集限制（FR-304）。
// M6 落地：出口审计与脱敏（FR-305）+ 结果回传（FR-306）。
// 沙箱接法（方案 A，spike 已验证）：nodeModules 挂载 @barbican/cap 薄包装 → 转发 env.dbQuery 宿主函数。
// 本骨架顺带做运行时冒烟：加载 QuickJS-WASM 并执行 1+1，验证版本配对约束（PRD 3.3）。
import qjsWasmfile from '@jitl/quickjs-ng-wasmfile-release-sync';
import { loadQuickJs, type LoadQuickJsOptions } from '@sebastianwessel/quickjs';
import { DIRS, LIMITS } from '@barbican/shared';

console.log('[瓮城] 骨架就绪 —— 域 3（内网可信执行）');
console.log(`[瓮城] 结果目录: ${DIRS.results} · 超时熔断: ${LIMITS.execTimeoutMs}ms（M2 实现）`);

// 上游打包缺陷：wasmfile 包未声明 type:module，exports.types 指向 CJS 形态的 index.d.ts
// （dist 内虽有 index.d.mts 但 exports 未引用），类型层面 default import / 动态 import
// 拿到的都是 exports 命名空间或 interop 包装层，而非 variant 本身（类型与运行时永远分叉）。
// 运行时走 .mjs 真 ESM，default export 即 variant（spike 实测可用），故仅在此做类型层矫正。
const variant = qjsWasmfile as unknown as LoadQuickJsOptions;
const { runSandboxed } = await loadQuickJs(variant);
const result = await runSandboxed(async ({ evalCode }) => evalCode('export default 1 + 1'));

if (result.ok) {
  console.log(`[瓮城] 运行时冒烟: 1+1 = ${result.data}`);
} else {
  console.error('[瓮城] 运行时冒烟失败:', result.error);
  process.exitCode = 1;
}

console.log('[瓮城] TODO(M2): better-sqlite3 readonly 连接 + executionTimeout 熔断 + 每任务新 context');