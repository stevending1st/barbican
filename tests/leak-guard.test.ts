// A1/A2/A3 回归：结果列 alias 绕过、SQL 变形绕过、任务级取数预算。
// 这三项共同点：防护原本按「值长什么样」判断，改个列名或套个函数就穿。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createDbBridge, findSensitiveDeformation, type DbBridge } from '../apps/barbican/src/db.ts';
import { applyPrivacy } from '../apps/barbican/src/privacy.ts';
import { randomBytes } from 'node:crypto';
import { LIMITS } from '@barbican/shared';

let pass = 0;
const failures: string[] = [];
const check = (name: string, condition: boolean): void => {
  if (condition) pass += 1;
  else failures.push(name);
};

const salt = randomBytes(32);
const dir = mkdtempSync(path.join(tmpdir(), 'barbican-leak-'));
const dbPath = path.join(dir, 'leak.db');

// ---- 构造测试库：6 个同城用户（满足 k=5）+ 1 条公开目录 + 500 行批量表 ----
{
  const seed = new Database(dbPath);
  seed.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, id_card TEXT, city TEXT);
    CREATE TABLE gov (resource_name TEXT, provider TEXT);
    CREATE TABLE bulk (id INTEGER PRIMARY KEY, v TEXT);
  `);
  const ins = seed.prepare('INSERT INTO users (name, phone, id_card, city) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 6; i += 1) {
    ins.run(`张三${i}`, `1380000000${i}`, `3301021990010100${i}`, '杭州市');
  }
  seed.prepare('INSERT INTO gov (resource_name, provider) VALUES (?, ?)').run('进出口企业名录', '省商务厅');
  const insBulk = seed.prepare('INSERT INTO bulk (v) VALUES (?)');
  seed.transaction(() => {
    for (let i = 0; i < 500; i += 1) insBulk.run(`row-${i}`);
  })();
  seed.close();
}

/** 探针：返回成功行数，或宿主侧记录的失败码。 */
function probe(bridge: DbBridge, sql: string, params: unknown[] = []): { ok: boolean; rows?: unknown[]; code?: string; message?: string } {
  try {
    return { ok: true, rows: bridge.query(sql, params) };
  } catch {
    const fail = bridge.takeLastError();
    return { ok: false, code: fail?.code, message: fail?.message };
  }
}

// ============ A1：alias 绕不过列级脱敏 ============
{
  const bridge = createDbBridge(dbPath);
  bridge.resetTaskState();
  const res = probe(bridge, 'SELECT name AS n, city AS c FROM users');
  check('A1 正常查询可取数', res.ok && res.rows?.length === 6);

  const origins = bridge.takeColumnOrigins();
  check('A1 采集到 alias → 原始列名', origins.n === 'name' && origins.c === 'city');

  const sensitiveValues = new Set(bridge.takeSensitiveValues());
  check('A1 采集到敏感列原值', sensitiveValues.has('张三0') && !sensitiveValues.has('杭州市'));

  const rows = res.rows as Record<string, unknown>[];
  const fixed = applyPrivacy(rows, { salt, columnOrigins: origins, sensitiveValues });
  check('A1 还原列名后姓名被假名化', String(fixed.rows[0].n).startsWith('ps_'));
  check('A1 公开列 city 不被假名化', fixed.rows[0].c === '杭州市');
  check('A1 k-匿名不误杀（6 行同城 ≥ k=5）', fixed.rows.length === 6);

  // JS 层改名：`rows.map(r => ({ x: r.n }))` 让列名映射失效，靠值级污点兜住。
  const renamed = rows.map((r) => ({ x: r.n, c: r.c }));
  const byValue = applyPrivacy(renamed, { salt, sensitiveValues });
  check('A1 JS 层改名后仍被假名化', String(byValue.rows[0].x).startsWith('ps_'));
  const noValueTaint = applyPrivacy(renamed, { salt });
  check('A1 无值级污点时改名泄露（漏洞基线）', noValueTaint.rows[0].x === '张三0');

  // 对照基线：不传映射时漏洞仍然成立——这证明修复依赖宿主侧列来源，而非列名猜测。
  const leak = applyPrivacy(rows, { salt });
  check('A1 无列来源映射时 alias 泄露（漏洞基线）', leak.rows[0].n === '张三0');

  bridge.close();
}

// ============ A2：敏感列不得进入变形函数 / 字符串拼接 ============
{
  const bridge = createDbBridge(dbPath);
  bridge.resetTaskState();

  const substr = probe(bridge, 'SELECT substr(phone, 1, 3) AS p FROM users LIMIT 1');
  check('A2 substr(phone) 被拒', !substr.ok && substr.code === 'UNSAFE_QUERY');
  check('A2 拒绝原因指明具体表达式', Boolean(substr.message?.includes('substr(phone)')));

  const hex = probe(bridge, 'SELECT hex(id_card) AS h FROM users LIMIT 1');
  check('A2 hex(id_card) 被拒', !hex.ok && hex.code === 'UNSAFE_QUERY');

  const concat = probe(bridge, 'SELECT name || city AS k FROM users LIMIT 1');
  check('A2 敏感列参与 || 拼接被拒', !concat.ok && concat.code === 'UNSAFE_QUERY');

  const castExpr = probe(bridge, 'SELECT CAST(id_card AS INTEGER) AS c FROM users LIMIT 1');
  check('A2 cast 敏感列被拒', !castExpr.ok && castExpr.code === 'UNSAFE_QUERY');

  // 不误伤：字符串字面量里的 'phone' 是数据不是列名
  const literal = probe(bridge, "SELECT replace(city, 'phone', 'x') AS r FROM users LIMIT 1");
  check('A2 字符串字面量不误伤', literal.ok);

  // 不误伤：公开目录列可以正常变形
  const publicCol = probe(bridge, 'SELECT upper(resource_name) AS r FROM gov LIMIT 1');
  check('A2 公开列 upper() 放行', publicCol.ok);

  // 不误伤：常规聚合
  const agg = probe(bridge, 'SELECT city, COUNT(*) AS cnt FROM users GROUP BY city');
  check('A2 常规聚合放行', agg.ok);

  // 变形检测可直接单测（不依赖 bridge）
  check('A2 检测器识别嵌套函数', findSensitiveDeformation('SELECT substr(upper(phone), 1, 3) FROM users') !== null);
  check('A2 检测器对纯常量调用返回 null', findSensitiveDeformation("SELECT upper('abc')") === null);

  bridge.close();
}

// ============ A3：任务级取数预算 ============
{
  const bridge = createDbBridge(dbPath);
  bridge.resetTaskState();

  // 次数预算：32 次放行，第 33 次拒绝
  let allowed = 0;
  for (let i = 0; i < LIMITS.maxQueriesPerTask; i += 1) {
    if (probe(bridge, 'SELECT id FROM users LIMIT 1').ok) allowed += 1;
  }
  check(`A3 前 ${LIMITS.maxQueriesPerTask} 次查询放行`, allowed === LIMITS.maxQueriesPerTask);

  const over = probe(bridge, 'SELECT id FROM users LIMIT 1');
  check('A3 超出次数预算被拒', !over.ok && over.code === 'QUERY_BUDGET_EXCEEDED');

  // 粘性：guest 可以 try/catch 掉一次错误继续跑，封禁必须跨调用保持
  const afterCatch = probe(bridge, 'SELECT 1 AS x');
  check('A3 超限后任何查询仍被拒（粘性）', !afterCatch.ok && afterCatch.code === 'QUERY_BUDGET_EXCEEDED');

  // 新任务复位：预算不跨任务残留
  bridge.resetTaskState();
  check('A3 resetTaskState 后预算恢复', probe(bridge, 'SELECT 1 AS x').ok);

  bridge.close();
}

// ============ A3：累计行数预算（单次上限内，累计超限）============
{
  const bridge = createDbBridge(dbPath);
  bridge.resetTaskState();

  let lastCode: string | undefined;
  let okCount = 0;
  for (let i = 0; i < 12; i += 1) {
    const r = probe(bridge, 'SELECT id FROM bulk LIMIT 500');
    if (r.ok) okCount += 1;
    else lastCode = r.code;
  }
  // 500 行/次 × 10 次 = 5000（等于上限，放行）；第 11 次累计 5500 > 5000 被拒
  check('A3 单次 500 行（未超单次上限）放行', okCount === 10);
  check('A3 累计行数超限被拒', lastCode === 'QUERY_BUDGET_EXCEEDED');

  bridge.close();
}

rmSync(dir, { recursive: true, force: true });

// ---- 汇总 ----
if (failures.length > 0) {
  console.error(`\n[leak-guard] 失败 ${failures.length} 项 / 通过 ${pass} 项`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log(`[leak-guard] 全部通过（${pass} 项）`);
