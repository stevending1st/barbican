/** 结果读取与定期清理（FR-306 反向通道）：域 1 侧代前端读取 tmp/results/（已脱敏内容，设计内行为）。
 *  清理策略：每次 GET 搭车一次 mtime 清扫（超 TTL 的文件删除）——读取不即删，
 *  保留页面刷新后的回看能力，也避免轮询竞态下的 found 假阴性。 */
import { readdirSync, readFileSync, existsSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DIRS, resultFileName, errorFileName, type TaskOutcome, type TaskId } from '@barbican/shared';
import { resolveRepoRoot } from '@barbican/shared/node';

const RESULT_TTL_MS = 10 * 60 * 1000;

export function readOutcome(taskId: TaskId): TaskOutcome | null {
  const resultsDir = path.join(resolveRepoRoot(), DIRS.results);
  const jsonPath = path.join(resultsDir, resultFileName(taskId));
  const errorPath = path.join(resultsDir, errorFileName(taskId));
  const file = existsSync(jsonPath) ? jsonPath : existsSync(errorPath) ? errorPath : null;
  return file ? parseOutcomeFile(file) : null;
}

function parseOutcomeFile(file: string): TaskOutcome | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as TaskOutcome;
  } catch {
    return null; // 损坏文件按不存在处理（前端继续轮询直至超时）
  }
}

/** 搭车清理：删除 mtime 超过 TTL 的结果文件（FR-306「定时任务」选项，免额外定时器）。 */
export function sweepOldResults(): number {
  const resultsDir = path.join(resolveRepoRoot(), DIRS.results);
  if (!existsSync(resultsDir)) return 0;
  const deadline = Date.now() - RESULT_TTL_MS;
  let removed = 0;
  for (const name of readdirSync(resultsDir)) {
    // 仅清理 .json / .error 扩展名（shared 命名约定），避免误删目录内其它文件。
    if (!/\.(json|error)$/.test(name)) continue;
    try {
      const p = path.join(resultsDir, name);
      if (statSync(p).mtimeMs < deadline) {
        unlinkSync(p);
        removed += 1;
      }
    } catch {
      /* 单文件异常忽略 */
    }
  }
  return removed;
}
