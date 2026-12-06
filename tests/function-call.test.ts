// B1/B2/B3 回归：参数化执行、按名解析可调用函数、调用审计。
// 这三项合起来才叫「函数即服务」：能带参调用、只能调到已上线的那一份实现、每次调用留痕。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
// 注意：tests/ 下无 type:module，tsx 按 CJS 转译，顶层 await 不可用，故包 async 入口。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { FunctionManifest } from '@barbican/shared';

// 独立临时库：绝不碰 data/registry.db 与 demo.db（与 registry.test.ts 同约定）。
const dir = mkdtempSync(path.join(tmpdir(), 'barbican-fncall-'));
process.env.REGISTRY_DB_PATH = path.join(dir, 'registry.db');
const dataDbPath = path.join(dir, 'data.db');

{
  const seed = new Database(dataDbPath);
  seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
  seed.prepare('INSERT INTO t (v) VALUES (?)').run('x');
  seed.close();
}

const manifest = (patch: Partial<FunctionManifest> = {}): FunctionManifest => ({
  name: 'param-fn',
  version: '1.0.0',
  summary: '带参演示',
  specId: 'spec-param',
  inputs: [{ name: 'limit', type: 'number', required: true, description: '返回条数' }],
  outputSchema: [{ name: 'v', type: 'string', description: '值' }],
  outputShape: 'array',
  limits: { maxMemoryBytes: 8 * 1024 * 1024, maxExecMs: 3000, maxResultRows: 100 },
  caveats: ['仅演示范围'],
  ...patch,
});

// 带参函数：入参经能力模块 params 注入，guest 读不到宿主任何其它东西。
const PARAM_CODE = [
  `import { db, params } from '@barbican/cap';`,
  `const limit = Number(params.limit ?? 1);`,
  `const rows = await db.query('SELECT v FROM t LIMIT ' + (Number.isFinite(limit) ? limit : 1));`,
  `export default rows.map((r) => ({ v: r.v }));`,
].join('\n');

void (async () => {
  const { createDbBridge } = await import('../apps/barbican/src/db.ts');
  const { createSandboxRunner } = await import('../apps/barbican/src/sandbox.ts');
  const { registerFunction, registerService, promoteService, resolveCallable, recordInvocation, listInvocations, closeRegistry } =
    await import('../apps/barbican/src/registry.ts');

  let pass = 0;
  const failures: string[] = [];
  const check = (name: string, cond: boolean, detail = ''): void => {
    if (cond) pass += 1;
    else failures.push(`${name}${detail ? `：${detail}` : ''}`);
  };

  // ---- B1：入参真的进得了沙箱，且缺省为空对象 ----
  {
    const bridge = createDbBridge(dataDbPath);
    const runner = await createSandboxRunner(bridge);

    const withParams = await runner.runTask(PARAM_CODE, { limit: 1 });
    check('B1 带参执行成功', withParams.ok === true, withParams.ok ? '' : withParams.message);
    check('B1 入参生效', withParams.ok && withParams.rows.length === 1);

    // 不传参时 params 必须存在且为空对象：否则 guest 里的 params.limit 会抛 TypeError，
    // 让「零参数函数」与「带参函数」变成两种代码形态。
    const noParams = await runner.runTask(`import { params } from '@barbican/cap';\nexport default [{ n: Object.keys(params).length }];`);
    check('B1 缺省入参为空对象', noParams.ok && (noParams.rows[0] as { n: number }).n === 0);

    // 入参不能变成越权通道：params 是一份纯数据拷贝，不该夹带宿主函数。
    const probe = await runner.runTask(
      `import { params } from '@barbican/cap';
export default [{ hostFn: typeof params.dbQuery, keys: Object.keys(params).join(',') }];`,
      { limit: 1 },
    );
    const p = probe.ok ? (probe.rows[0] as { hostFn: string; keys: string }) : null;
    check('B1 入参不夹带宿主函数', p?.hostFn === 'undefined', JSON.stringify(p));
    check('B1 入参按调用方给的原样传入', p?.keys === 'limit', JSON.stringify(p));

    // 隔离面探针（FR-301）：QuickJS 里 globalThis 上存在 process/__fs/fetch 存根，
    // 光看 typeof 会误判成泄露。真正要钉住的是「拿不到宿主环境变量」与「调用即抛」。
    const iso = await runner.runTask(
      `let fsMsg = 'no-throw';
let fetchMsg = 'no-throw';
try { globalThis.__fs.readFileSync('demo.db'); } catch (e) { fsMsg = String(e); }
try { await fetch('http://127.0.0.1:1'); } catch (e) { fetchMsg = String(e); }
export default [{
  envKeys: globalThis.process?.env ? Object.keys(globalThis.process.env).sort().join(',') : 'none',
  fsMsg,
  fetchMsg,
}];`,
    );
    const isoRow = iso.ok ? (iso.rows[0] as { envKeys: string; fsMsg: string; fetchMsg: string }) : null;
    // process.env 是沙箱注入面，不是宿主环境：只该有 dbQuery 与 params 两个名字。
    check('B1 宿主环境变量不外泄', isoRow?.envKeys === 'dbQuery,params', JSON.stringify(isoRow));
    check('B1 fs 能力调用即抛', isoRow?.fsMsg !== 'no-throw', JSON.stringify(isoRow));
    check('B1 网络能力调用即抛', isoRow?.fetchMsg !== 'no-throw', JSON.stringify(isoRow));

    bridge.close();
  }

  // ---- B2：只能调到已上线的那一份实现 ----
  const reg = registerFunction({ code: PARAM_CODE, manifest: manifest() });
  check('B2 制品注册成功', reg.ok === true, reg.ok ? '' : reg.reason);
  if (!reg.ok) {
    console.error(`[function-call] 前置失败：制品未能注册 —— ${reg.reason}`);
    closeRegistry();
    rmSync(dir, { recursive: true, force: true });
    process.exit(1);
  }

  check('B2 未挂服务时解析不到', resolveCallable('param-fn').ok === false);
  const svc = registerService(reg.fn.id, { endpoint: 'fn://param-fn' });
  check('B2 挂服务成功且默认 draft', svc.ok === true && svc.service.status === 'draft');

  const draft = resolveCallable('param-fn');
  check('B2 draft 不可调用', draft.ok === false && draft.code === 'FUNCTION_NOT_LIVE', draft.ok ? 'ok' : draft.reason);

  const promoted = promoteService('param-fn', '1.0.0');
  check('B2 上线成功', promoted.ok === true, promoted.ok ? '' : promoted.reason);

  const live = resolveCallable('param-fn');
  check('B2 上线后可解析', live.ok === true);
  check('B2 解析出的实现带 codeHash 锚点', live.ok && live.fn.codeHash === reg.fn.codeHash);
  check('B2 按版本解析同样命中', resolveCallable('param-fn', '1.0.0').ok === true);
  check('B2 不存在的版本解析失败', resolveCallable('param-fn', '9.9.9').ok === false);
  check('B2 不存在的函数名解析失败', resolveCallable('no-such-fn').ok === false);

  // ---- B3：每次调用都留痕，成功失败都留 ----
  if (live.ok) {
    recordInvocation({
      taskId: 'task-ok',
      serviceId: live.service.id,
      serviceName: live.fn.name,
      version: live.fn.version,
      codeHash: live.fn.codeHash,
      paramsDigest: 'digest-1',
      ok: true,
      rowsCount: 1,
      elapsedMs: 42,
    });
    recordInvocation({
      taskId: 'task-fail',
      serviceId: live.service.id,
      serviceName: live.fn.name,
      version: live.fn.version,
      codeHash: live.fn.codeHash,
      paramsDigest: 'digest-2',
      ok: false,
      errorCode: 'EXEC_TIMEOUT',
      elapsedMs: 5000,
    });
    const rows = listInvocations('param-fn');
    check('B3 调用写入审计', rows.length === 2, `实际 ${rows.length}`);
    const failed = rows.find((r) => r.task_id === 'task-fail');
    check('B3 失败调用同样留痕', Boolean(failed));
    check('B3 审计记录错误码', failed?.error_code === 'EXEC_TIMEOUT');
    const ok = rows.find((r) => r.task_id === 'task-ok');
    check('B3 审计带 codeHash', ok?.code_hash === reg.fn.codeHash);
    check('B3 审计只存入参摘要', ok?.params_digest === 'digest-1' && !('params' in (ok ?? {})));
  }

  closeRegistry();
  rmSync(dir, { recursive: true, force: true });

  if (failures.length > 0) {
    console.error(`[function-call] 失败 ${failures.length} 项：`);
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exit(1);
  }
  console.log(`[function-call] 全部通过（${pass} 项）：参数注入 · 上线门禁 · 调用留痕`);
})();
