// 流水线段 4/5：函数注册表与服务挂载单测（已纳入版本控制，根目录 pnpm test）。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
// 用独立临时库，绝不碰 data/registry.db 与 demo.db。
// 注意：tests/ 下无 type:module，tsx 按 CJS 转译，顶层 await 不可用，故包 async 入口。
import { existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { FunctionManifest } from '@barbican/shared';

const TEST_DB = path.join(tmpdir(), `barbican-registry-test-${Date.now()}.db`);
process.env.REGISTRY_DB_PATH = TEST_DB;

const CODE = [
  `import { db } from '@barbican/cap';`,
  `const rows = await db.query('SELECT 1 AS n');`,
  'export default rows;',
].join('\n');

const manifest = (patch: Partial<FunctionManifest> = {}): FunctionManifest => ({
  name: 'demo-fn',
  version: '1.0.0',
  summary: '演示函数',
  specId: 'spec-demo',
  inputs: [{ name: 'id', type: 'string', required: true, description: '标识' }],
  outputSchema: [{ name: 'n', type: 'number', description: '计数' }],
  outputShape: 'array',
  limits: { maxMemoryBytes: 8 * 1024 * 1024, maxExecMs: 3000, maxResultRows: 100 },
  caveats: ['仅演示范围'],
  ...patch,
});

void (async () => {
  // 环境变量必须在模块求值前就位，故动态 import。
  const { registerFunction, getFunction, listFunctions, registerService, listServices, setServiceStatus, closeRegistry } =
    await import('../apps/barbican/src/registry.ts');

  let pass = 0;
  const failures: string[] = [];
  const expect = (name: string, cond: boolean, detail = ''): void => {
    if (cond) pass += 1;
    else failures.push(`${name}${detail ? `：${detail}` : ''}`);
  };

  // 1) 合法制品可注册，且制品字段如实（artifactKind 不粉饰成 wasm）。
  const r1 = registerFunction({ code: CODE, manifest: manifest() });
  expect('合法制品注册成功', r1.ok === true, r1.ok ? '' : r1.reason);
  if (r1.ok) {
    expect('制品有哈希锚点', r1.fn.codeHash.startsWith('sha256:'));
    expect('制品形态如实标注', r1.fn.artifactKind === 'quickjs-wasm-payload', r1.fn.artifactKind);
    expect('确定性由静态事实推出', r1.fn.determinism.pure === true);
    expect('准入结果随制品留档', r1.fn.admission.passed === true && r1.fn.admission.checks.length > 0);
    expect('算法规格可回溯', r1.fn.specId === 'spec-demo');
  }

  // 2) 准入不通过则不落库——但要把逐条理由带回去。
  const countBefore = listFunctions().length;
  const r2 = registerFunction({ code: "require('fs');\nexport default [];", manifest: manifest({ name: 'bad-fn' }) });
  expect('越界制品被拒', r2.ok === false);
  expect('拒绝时附准入清单', !r2.ok && (r2.admission?.checks.length ?? 0) > 0);
  expect('被拒制品不落库', listFunctions().length === countBefore, `实际 ${listFunctions().length}`);

  // 3) 同名同版本不覆盖：静默替换会让已上线服务悄悄换实现。
  const r3 = registerFunction({ code: CODE, manifest: manifest() });
  expect('同名同版本重复注册被拒', r3.ok === false);
  expect('提示升版本号', !r3.ok && r3.reason.includes('已存在'), r3.ok ? '' : r3.reason);

  // 4) 升版本后可注册，且两条历史都在（可追溯）。
  const r4 = registerFunction({ code: CODE + '\n// v2', manifest: manifest({ version: '1.1.0' }) });
  expect('升版本可注册', r4.ok === true, r4.ok ? '' : r4.reason);
  expect('历史版本保留', listFunctions().filter((f) => f.name === 'demo-fn').length === 2);

  // 5) 服务挂载默认 draft：注册制品 ≠ 对外上线。
  if (r1.ok) {
    const s1 = registerService(r1.fn.id, { endpoint: '/fn/demo-fn' });
    expect('服务挂载成功', s1.ok === true, s1.ok ? '' : s1.reason);
    if (s1.ok) {
      expect('默认状态为 draft', s1.service.status === 'draft', s1.service.status);
      expect('默认证明模式为 none', s1.service.attestation.mode === 'none');
      expect('默认配额按策略下发', s1.service.quota.requestsPerMinute > 0);
      expect('可提升为 active', setServiceStatus(s1.service.id, 'active') === true);
      const active = listServices().find((s) => s.id === s1.service.id);
      expect('状态已持久化', active?.status === 'active', String(active?.status));
    }
  }

  // 6) 制品不存在时不能挂服务——避免出现指向空实现的服务端点。
  const s2 = registerService('not-a-real-id', { endpoint: '/fn/ghost' });
  expect('幽灵制品挂服务被拒', s2.ok === false);

  // 7) 读取接口：存在返回、不存在返回 null。
  if (r1.ok) {
    expect('按 id 可读回', getFunction(r1.fn.id)?.name === 'demo-fn');
  }
  expect('不存在的 id 返回 null', getFunction('nope') === null);

  closeRegistry();
  for (const suffix of ['', '-wal', '-shm']) {
    const f = TEST_DB + suffix;
    if (existsSync(f)) {
      try {
        unlinkSync(f);
      } catch {
        /* Windows 上偶发占用，清理失败不影响断言 */
      }
    }
  }

  for (const f of failures) console.log('✗', f);
  console.log(`段 4/5 注册表与服务：${pass}/${pass + failures.length} 通过`);

  process.exit(failures.length > 0 ? 1 : 0);
})();
