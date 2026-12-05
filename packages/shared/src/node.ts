/** Node 侧工具（仅经 @barbican/shared/node 子路径引用）。主入口保持纯类型与常量、
 *  无副作用，Node 侧与 Next 侧均可引用；本文件引入 node 内建模块，浏览器侧切勿直接引用。
 *  M3 统一设计三域路径解析（见 gate 骨架注释），替代各 app 自带副本。 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKSPACE_MARKER = 'pnpm-workspace.yaml';

/** 从本模块 URL 上溯定位仓库根（含 pnpm-workspace.yaml 的目录）。
 *  与 cwd 及启动方式（tsx src / node dist）无关。 */
export function resolveRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(path.join(dir, WORKSPACE_MARKER))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`未能定位仓库根（上溯未见 ${WORKSPACE_MARKER}）`);
    dir = parent;
  }
}
