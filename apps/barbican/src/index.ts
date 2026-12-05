/** 瓮城常驻 worker（域 3 · 可信执行）：监听 tmp/inbound → 沙箱执行 → 结果落盘 → 清理任务文件。
 *  范围：FR-301~304 + FR-306 结果通路；出口审计与脱敏（FR-305）已落地，见 sanitize.ts。
 *  任务文件由域 2 经 renameSync 原子摆渡而来（FR-204），'add' 事件即完整文件。 */
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import path from 'node:path';
import chokidar from 'chokidar';
import {
  DIRS,
  ENV_KEYS,
  ERROR_CODES,
  resultFileName,
  errorFileName,
  type TaskOutcome,
} from '@barbican/shared';
import { resolveRepoRoot } from '@barbican/shared/node';
import { createDbBridge } from './db.js';
import { createSandboxRunner } from './sandbox.js';
import { sanitizeRows, sanitizeText } from './sanitize.js';

const log = (...args: unknown[]) => console.log('[瓮城]', ...args);

async function main(): Promise<void> {
  const repoRoot = resolveRepoRoot();
  const outboundDir = path.join(repoRoot, DIRS.outbound);
  const inboundDir = path.join(repoRoot, DIRS.inbound);
  const resultsDir = path.join(repoRoot, DIRS.results);
  // FR-201 / FR-306：确保摆渡通道与结果目录存在（barbican 独立运行时不依赖 gate 先启动）。
  for (const dir of [outboundDir, inboundDir, resultsDir]) mkdirSync(dir, { recursive: true });

  // FR-302：数据库路径经环境变量注入（相对路径按仓库根解析）；默认仓库根 demo.db（PRD 6.1 预置，pnpm seed-demo 生成）。
  const dbPath = path.resolve(repoRoot, process.env[ENV_KEYS.barbicanDbPath] ?? 'demo.db');
  if (!existsSync(dbPath)) {
    console.error(`[瓮城] 数据库不存在: ${dbPath}`);
    console.error(`[瓮城] 请先运行: pnpm seed-demo（或设置 ${ENV_KEYS.barbicanDbPath} 指向既有库）`);
    process.exit(1);
  }
  const db = createDbBridge(dbPath);
  log(`数据库就绪（只读）: ${dbPath}`);

  const runner = await createSandboxRunner(db);
  await runner.warmUp(); // PRD 6.1 预热：提前完成 WASM/context 冷启动
  log('沙箱预热完成（Wasm 进程级复用 · 每任务新建 context）');

  const processTask = async (taskPath: string): Promise<void> => {
    const base = path.basename(taskPath);
    if (!base.endsWith('.task.ts')) return; // 仅处理任务文件；.sig 是否随渡待 M3 确认（FR-204）
    const taskId = base.slice(0, -'.task.ts'.length);

    log(`捕获任务 ${taskId}，沙箱执行中…`);
    const t0 = Date.now();
    let outcome: TaskOutcome;
    try {
      const code = readFileSync(taskPath, 'utf8');
      const result = await runner.runTask(code);
      // FR-305：落盘前脱敏——行值与错误消息同一规则（插入点即唯一出口）。
      outcome = result.ok
        ? { taskId, ok: true, rows: sanitizeRows(result.rows) }
        : { taskId, ok: false, code: result.code, message: sanitizeText(result.message), domain: 'barbican' };
    } catch (err) {
      // 单任务失败对主进程零影响（PRD 非功能需求）；此层仅兜住文件读写异常。
      outcome = {
        taskId,
        ok: false,
        code: ERROR_CODES.UNKNOWN,
        message: sanitizeText(err instanceof Error ? err.message : String(err)),
        domain: 'barbican',
      };
    }

    // FR-306：结果落盘（FR-305 脱敏已在 outcome 构造处接入）；随后删除任务文件（外网副本已由 gate renameSync 销毁）。
    const outName = outcome.ok ? resultFileName(taskId) : errorFileName(taskId);
    writeFileSync(path.join(resultsDir, outName), JSON.stringify(outcome, null, 2), 'utf8');
    try {
      unlinkSync(taskPath);
    } catch {
      log(`警告: 任务文件已不存在或无法删除: ${base}`);
    }

    const elapsed = Date.now() - t0;
    if (outcome.ok) {
      log(`任务 ${taskId} 完成（${elapsed}ms · ${outcome.rows.length} 行）→ tmp/results/${outName}`);
    } else {
      log(`任务 ${taskId} 失败（${elapsed}ms · ${outcome.code}: ${outcome.message}）→ tmp/results/${outName}`);
    }
  };

  // 任务串行处理：better-sqlite3 同步 + db 桥错误记录为单槽位，并发会互相污染；
  // 演示节奏亦为单文件逐个摆渡。
  let chain: Promise<void> = Promise.resolve();
  const watcher = chokidar.watch(inboundDir, { ignoreInitial: true, depth: 0 });
  watcher.on('add', (file) => {
    chain = chain.then(() => processTask(file)).catch((err) => log('任务处理异常:', err));
  });
  log(`监听 inbound 任务: ${inboundDir}`);

  const shutdown = () => {
    void watcher.close().then(() => {
      db.close();
      log('已退出');
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[瓮城] 启动失败:', err);
  process.exit(1);
});
