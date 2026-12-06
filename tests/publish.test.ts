// 发布链路回归（B 路径）：选方案 → 重新生成 → 注册信封投递。
//
// 守的是四件事：
//   1. 发布的一切依据都来自服务端留档——前端传来的 taskId/plan 先过留档核对，没有就不做；
//   2. 只有「执行成功 + 方案被探针核实可落地」的轮次才可发布——绕过可行性裁决的口子不存在；
//   3. 注册信封整份签名落盘，且刻意不含 version / limits（这两项是域 3 的权力）；
//   4. 注册轮次照常留档，前端可沿用 /api/result 轮询等 registered 回执。
//
// 注意：LLM 用 mock 夹具（与 /api/ask 同一套），签名用测试内生成的 Ed25519 私钥，
// 会话库指向临时目录——绝不碰 data/sessions.db 与注册表。投递文件落在仓库 tmp/outbound，
// 测试结束逐一删除（城门未运行时文件会留存，属正常现象）。
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FeasibilityVerdict, AlgorithmSpec } from '@barbican/shared';
import { buildIntentDraft, applyClarifyAnswers, toIntentSpec, parseRegisterEnvelope } from '@barbican/shared';
import { resolveRepoRoot } from '@barbican/shared/node';

const dir = mkdtempSync(path.join(tmpdir(), 'barbican-publish-'));
process.env.SESSIONS_DB_PATH = path.join(dir, 'sessions.db');

// 测试内生成密钥：PKCS#8 PEM（与 gen-keys 产物同格式），sign-deliver 按 SCOUT_PRIVATE_KEY_PATH 加载。
const { privateKey } = generateKeyPairSync('ed25519');
const keyPath = path.join(dir, 'scout-private.pem');
{
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  writeFileSync(keyPath, pem, 'utf8');
}
process.env.SCOUT_PRIVATE_KEY_PATH = keyPath;

void (async () => {
  const { randomUUID } = await import('node:crypto');
  const { publishFunction } = await import('../apps/scout/lib/publish.ts');
  const { recordAsk, recordOutcome, closeSessionsForTest } = await import('../apps/scout/lib/session-store.ts');

  let pass = 0;
  const failures: string[] = [];
  const check = (name: string, cond: boolean, detail = ''): void => {
    if (cond) pass += 1;
    else failures.push(`${name}${detail ? `：${detail}` : ''}`);
  };

  // ---- 留档夹具：一轮「执行成功」的可发布记录 ----
  const clarified = applyClarifyAnswers(buildIntentDraft('做外贸出口生意，哪些数据有用？'), [
    { field: 'usage', values: ['demonstration'] },
  ]);
  if (!clarified.ok) throw new Error(`夹具意图未澄清：${clarified.reason}`);
  const intent = toIntentSpec(clarified.draft, `intent-${randomUUID()}`);
  const spec: AlgorithmSpec = {
    id: 'spec-seed',
    intentId: intent.id,
    inputs: [],
    steps: [{ order: 1, action: '按地区聚合资源数', target: 'gov_resources' }],
    rules: [],
    outputSchema: [{ name: '地区', type: 'string', description: '资源所在地区' }],
    caveats: ['目录口径不代表业务事实。'],
  };
  const verdict: FeasibilityVerdict = {
    intentId: intent.id,
    sources: [],
    coverageRatio: 1,
    missing: [],
    blockers: [],
    scores: { dataSupport: 1, coverage: 1, actionability: 1, complianceRisk: 0.3 },
    decision: 'viable',
    probed: true,
    plans: [
      {
        plan: '外贸证据资源分布',
        out: '能算出哪些地区的资源含外贸证据字段',
        landableRegions: 3,
        regions: 3,
        ratio: 1,
        bestRegion: '某市',
        coreResource: '某资源',
        openType: '公开',
        updateFrequency: '每月',
        missing: [],
        blockers: [],
      },
      {
        plan: '外贸总额趋势',
        out: '需要高频更新数据',
        landableRegions: 0,
        regions: 2,
        ratio: 0,
        bestRegion: null,
        coreResource: null,
        openType: null,
        updateFrequency: null,
        missing: ['高频更新数据'],
        blockers: [{ kind: 'outcome', detail: '字段证据不齐' }],
      },
    ],
  };

  const seedRecord = (over: { status?: 'pending' | 'done'; withArchive?: boolean } = {}): string => {
    const taskId = randomUUID();
    const withArchive = over.withArchive ?? true;
    recordAsk({
      taskId,
      question: '做外贸出口生意，哪些数据有用？',
      code: 'export default [];',
      source: 'llm',
      conversationId: null,
      intent: withArchive ? intent : null,
      spec: withArchive ? spec : null,
      verdict: withArchive ? verdict : null,
    });
    if (over.status !== 'pending') {
      recordOutcome(taskId, { taskId, ok: true, rows: [{ a: 1 }] });
    }
    return taskId;
  };

  const mock = { provider: 'mock' as const };

  // ---- 请求防线：函数名规则 ----
  {
    const bad = await publishFunction({ taskId: randomUUID(), plan: 'x', fnName: 'Bad_Name!', override: mock });
    check('非法函数名被拒（stage=request）', bad.ok === false && bad.stage === 'request');
    const empty = await publishFunction({ taskId: '', plan: '', fnName: '', override: mock });
    check('空参数被拒', empty.ok === false && empty.stage === 'request');
  }

  // ---- 留档防线：不信任前端 ----
  {
    const missing = await publishFunction({ taskId: randomUUID(), plan: '外贸证据资源分布', fnName: 'fn-a', override: mock });
    check('找不到留档轮次被拒', missing.ok === false && missing.stage === 'record');

    const noArchive = seedRecord({ withArchive: false, status: 'done' });
    const noSpec = await publishFunction({ taskId: noArchive, plan: '外贸证据资源分布', fnName: 'fn-a', override: mock });
    check('缺意图/规格/裁决留档被拒（老记录不可发布）', noSpec.ok === false && noSpec.stage === 'record');

    const pending = seedRecord({ status: 'pending' });
    const notDone = await publishFunction({ taskId: pending, plan: '外贸证据资源分布', fnName: 'fn-a', override: mock });
    check('未执行成功的轮次被拒', notDone.ok === false && notDone.stage === 'record');
  }

  // ---- 方案防线：必须出自当时的可落地清单 ----
  {
    const taskId = seedRecord({ status: 'done' });
    const unknown = await publishFunction({ taskId, plan: '不存在的方案', fnName: 'fn-a', override: mock });
    check('裁决外的方案被拒', unknown.ok === false && unknown.stage === 'plan');
    check('拒绝时列出现有方案', unknown.ok === false && unknown.reason.includes('外贸证据资源分布'));

    const notLandable = await publishFunction({ taskId, plan: '外贸总额趋势', fnName: 'fn-a', override: mock });
    check('不可落地方案被拒', notLandable.ok === false && notLandable.stage === 'plan');
  }

  // ---- 正常路径：按选定方案重新生成 → 信封签名落盘 ----
  const delivered: string[] = [];
  try {
    const taskId = seedRecord({ status: 'done' });
    const ok = await publishFunction({
      taskId,
      plan: '外贸证据资源分布',
      fnName: 'evidence-by-region',
      override: mock,
    });
    check('发布成功', ok.ok === true, ok.ok ? '' : `${ok.stage}: ${ok.reason}`);
    if (ok.ok) {
      check('注册轮次有自己的 taskId（≠原轮次）', ok.taskId !== taskId);
      check('回执带函数名', ok.fnName === 'evidence-by-region');
      check('按方案新生成的规格 ≠ 原留档规格', ok.spec.id !== spec.id);

      const outbound = path.join(resolveRepoRoot(), 'tmp', 'outbound');
      const regPath = path.join(outbound, `${ok.taskId}.register.json`);
      const sigPath = path.join(outbound, `${ok.taskId}.sig`);
      check('.register.json 已落盘', existsSync(regPath));
      check('.sig 已落盘', existsSync(sigPath));
      delivered.push(regPath, sigPath);

      if (existsSync(regPath)) {
        const parsed = parseRegisterEnvelope(readFileSync(regPath, 'utf8'));
        check('信封通过 parseRegisterEnvelope 校验', parsed.ok, parsed.ok ? '' : parsed.reason);
        if (parsed.ok) {
          check('manifest.name = 用户给的函数名', parsed.envelope.manifest.name === 'evidence-by-region');
          check('manifest.summary 指向选定方案', parsed.envelope.manifest.summary.includes('外贸证据资源分布'));
          check('specId 回溯到新规格', parsed.envelope.specId === ok.spec.id);
          check('信封不含 version（版本由注册表分配）', !('version' in parsed.envelope));
          check('信封不含 limits（预算由平台覆盖）', !('limits' in parsed.envelope));
          check('outputSchema 非空（空清单注册不出去）', parsed.envelope.manifest.outputSchema.length > 0);
          check('caveats 随信封投递', parsed.envelope.manifest.caveats.length > 0);
        }
      }

      // ---- 改代码重发新版本（republish）----
      // 先给注册轮回填 registered 回执：getLatestFunctionRecord 只认「注册成功」的轮次。
      const { republishFunction } = await import('../apps/scout/lib/publish.ts');
      recordOutcome(ok.taskId, {
        taskId: ok.taskId,
        ok: true,
        rows: [],
        registered: {
          name: 'evidence-by-region',
          version: '1.0.0',
          codeHash: 'sha256:seed',
          specId: ok.spec.id,
          serviceStatus: 'active',
        },
      });

      const noFn = await republishFunction({ fnName: 'never-registered', code: 'export default [];', conversationId: null });
      check('未注册成功的函数名拒绝发新版本', noFn.ok === false && noFn.stage === 'record');
      const badName = await republishFunction({ fnName: 'Bad_Name!', code: 'export default [];', conversationId: null });
      check('republish 同样校验函数名规则', badName.ok === false && badName.stage === 'request');

      const evil = await republishFunction({ fnName: 'evidence-by-region', code: "const fs = require('fs');", conversationId: null });
      check('新代码被 AST 拦截', evil.ok === false && evil.stage === 'ast');
      check('拦截时带回被拒代码', evil.ok === false && evil.code === "const fs = require('fs');");

      const revised = await republishFunction({
        fnName: 'evidence-by-region',
        code: 'export default [{ region: "某市", count: 2 }];',
        conversationId: null,
      });
      check('改代码发新版本成功', revised.ok === true, revised.ok ? '' : `${revised.stage}: ${revised.reason}`);
      if (revised.ok) {
        check('新版本有自己的 taskId', revised.taskId !== ok.taskId);
        const revPath = path.join(resolveRepoRoot(), 'tmp', 'outbound', `${revised.taskId}.register.json`);
        const revSig = path.join(resolveRepoRoot(), 'tmp', 'outbound', `${revised.taskId}.sig`);
        check('新版本信封已落盘', existsSync(revPath) && existsSync(revSig));
        delivered.push(revPath, revSig);
        if (existsSync(revPath)) {
          const parsed = parseRegisterEnvelope(readFileSync(revPath, 'utf8'));
          const prevParsed = parseRegisterEnvelope(readFileSync(regPath, 'utf8'));
          check('新版本信封通过校验', parsed.ok, parsed.ok ? '' : parsed.reason);
          check('上次信封参照可解析', prevParsed.ok);
          if (parsed.ok && prevParsed.ok) {
            check('新版本沿用同一函数名', parsed.envelope.manifest.name === 'evidence-by-region');
            // manifest 原样沿用：与**上次注册信封**逐字节一致，而不是与夹具 spec 一致
            // （publish 本来就按方案重新生成过规格，参照物只能是上次投出去的承诺）。
            check(
              'manifest 原样沿用（与上次注册信封逐字段一致，不被重拼改口）',
              JSON.stringify(parsed.envelope.manifest) === JSON.stringify(prevParsed.envelope.manifest),
            );
            check('新 specId（新制品节点，不冒充上次注册）', parsed.envelope.specId !== ok.spec.id);
            check('信封仍不含 version / limits', !('version' in parsed.envelope) && !('limits' in parsed.envelope));
          }
        }
        // 给修订轮回填 registered 回执后，按函数名找回的最近注册轮应指向修订轮。
        recordOutcome(revised.taskId, {
          taskId: revised.taskId,
          ok: true,
          rows: [],
          registered: {
            name: 'evidence-by-region',
            version: '1.0.1',
            codeHash: 'sha256:revised',
            specId: revised.spec?.id ?? '',
            serviceStatus: 'active',
          },
        });
        const latest = await import('../apps/scout/lib/session-store.ts').then((m) => m.getLatestFunctionRecord('evidence-by-region'));
        check('留档可按函数名找回最近注册轮', latest !== null);
        if (latest) {
          check('找回的是修订轮（最新注册）', latest.record.taskId === revised.taskId);
          check('留档的 manifest 与投递一致', latest.manifest.name === 'evidence-by-region');
          check('留档记录代码来源为 edited（人改）', latest.record.codeSource === 'edited');
        }
      }
    }
  } finally {
    closeSessionsForTest(); // 先关库再删临时目录（WAL 文件被占用时 rmSync 会 EBUSY）
    for (const f of delivered) {
      try {
        unlinkSync(f);
      } catch {
        /* 已被清理 */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n发布链路测试：${pass} 项通过${failures.length ? `，${failures.length} 项失败` : ''}`);
  if (failures.length) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exit(1);
  }
})();
