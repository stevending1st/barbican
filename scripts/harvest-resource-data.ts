/** 真实明细数据收割器：把 hzdata 快照服务的预览数据灌进域 3 的 demo.db。
 *
 *  为什么收割而不让沙箱代码实时调外网：三域隔离的叙事是「域 3 的数据只进不出，
 *  域 1 的代码碰不到网」。快照数据必须先落进 demo.db（域 3 只读库的**离线补给**），
 *  沙箱代码才能按既有路径（DB 桥）查它——隔离模型零改动。
 *
 *  数据形态（hzdata.coze.site/api/tables/{sourceCode}）：
 *  - resource.preview.result.data[0] 是表头，其后是值行（每行与表头等长）；
 *  - 无分页：每份资源只有爬虫快照的几行真实数据（metadata.dataCount 是目录登记总量）；
 *  - source_code 与 gov_resources.source_code 一一对应，是 join key。
 *
 *  收割是幂等可续跑的：status 为 success/empty 的资源自动跳过，失败的可重试。
 */
import Database from 'better-sqlite3';
import path from 'node:path';

const BASE_URL = 'https://hzdata.coze.site/api/tables/';
// pnpm --filter exec 的 cwd 是包目录，必须按脚本位置锚定仓库根的 demo.db。
const DB_PATH = process.env.DEMO_DB_PATH ?? path.resolve(__dirname, '..', 'demo.db');

interface Args {
  where?: string;
  limit?: number;
  delayMs: number;
  concurrency: number;
  retryFailed: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { delayMs: 0, concurrency: 6, retryFailed: false };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--where') { args.where = argv[++i]; }
    else if (a === '--limit') { args.limit = Number(argv[++i]); }
    else if (a === '--delay') { args.delayMs = Number(argv[++i]); }
    else if (a === '--concurrency') { args.concurrency = Math.max(1, Number(argv[++i]) || 6); }
    else if (a === '--retry-failed') { args.retryFailed = true; }
  }
  return args;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function ensureTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS resource_data_meta (
      source_code TEXT PRIMARY KEY,
      title TEXT,
      header_json TEXT,
      row_count INTEGER,
      data_count INTEGER,
      crawl_time TEXT,
      fetched_at TEXT,
      status TEXT
    );
    CREATE TABLE IF NOT EXISTS resource_data (
      source_code TEXT NOT NULL,
      row_idx INTEGER NOT NULL,
      values_json TEXT NOT NULL,
      PRIMARY KEY (source_code, row_idx)
    );
  `);
}

/** 拉取并解析一份资源的快照。返回 null 表示网络/服务异常（不写入，留给重试）；
 *  HTTP 404 是上游明确说「没有这张表」（如 / 开头的遗留编码源码），属终态 absent。 */
async function fetchSnapshot(sourceCode: string): Promise<{
  status: 'success' | 'empty' | 'parse_error' | 'absent';
  title: string | null;
  header: string[] | null;
  rows: unknown[][] | null;
  dataCount: number | null;
  crawlTime: string | null;
} | null> {
  const url = BASE_URL + encodeURIComponent(sourceCode);
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  } catch {
    return null; // 网络失败：不算终态，可重试
  }
  if (res.status === 404) {
    return { status: 'absent', title: null, header: null, rows: null, dataCount: null, crawlTime: null };
  }
  if (!res.ok) return null; // 5xx/429 等：服务端临时问题，可重试
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    return null;
  }
  const root = payload as {
    metadata?: { title?: unknown; dataCount?: unknown };
    resource?: { crawlTime?: unknown; preview?: { result?: { data?: unknown } } };
  };
  const raw = root.resource?.preview?.result?.data;
  const rows = Array.isArray(raw) ? raw : null;
  // data[0] 表头；仅表头或空 → empty（上游确实没抓到数据，也是如实留痕的终态）
  if (!rows || rows.length === 0) {
    return {
      status: 'empty',
      title: typeof root.metadata?.title === 'string' ? root.metadata.title : null,
      header: null,
      rows: null,
      dataCount: typeof root.metadata?.dataCount === 'number' ? root.metadata.dataCount : null,
      crawlTime: typeof root.resource?.crawlTime === 'string' ? root.resource.crawlTime : null,
    };
  }
  const header = rows[0];
  const isStrArr = Array.isArray(header) && header.every((c) => typeof c === 'string');
  if (!isStrArr) return { status: 'parse_error', title: null, header: null, rows: null, dataCount: null, crawlTime: null };
  const body = rows.slice(1).filter((r) => Array.isArray(r) && r.length === (header as string[]).length);
  return {
    status: body.length > 0 ? 'success' : 'empty',
    title: typeof root.metadata?.title === 'string' ? root.metadata.title : null,
    header: header as string[],
    rows: body,
    dataCount: typeof root.metadata?.dataCount === 'number' ? root.metadata.dataCount : null,
    crawlTime: typeof root.resource?.crawlTime === 'string' ? root.resource.crawlTime : null,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const db = new Database(DB_PATH);
  ensureTables(db);

  const doneStatuses = args.retryFailed ? ['success', 'empty'] : ['success', 'empty', 'parse_error', 'absent'];
  const placeholders = doneStatuses.map(() => '?').join(',');
  const where = args.where ?? '1=1';
  const sql = `
    SELECT source_code, resource_name, data_volume FROM gov_resources
    WHERE (${where})
      AND source_code NOT IN (SELECT source_code FROM resource_data_meta WHERE status IN (${placeholders}))
    ORDER BY data_volume DESC
  `;
  const targets = db.prepare(sql).all(...doneStatuses) as { source_code: string; resource_name: string; data_volume: number }[];
  const todo = args.limit ? targets.slice(0, args.limit) : targets;
  console.log(`待收割：${todo.length} 份（过滤条件 ${args.where ?? '全部'}，节流 ${args.delayMs}ms）`);
  if (todo.length === 0) { console.log('全部已完成，无事可做。'); db.close(); return; }

  const upsertMeta = db.prepare(`
    INSERT INTO resource_data_meta (source_code, title, header_json, row_count, data_count, crawl_time, fetched_at, status)
    VALUES (@source_code, @title, @header_json, @row_count, @data_count, @crawl_time, @fetched_at, @status)
    ON CONFLICT(source_code) DO UPDATE SET
      title=excluded.title, header_json=excluded.header_json, row_count=excluded.row_count,
      data_count=excluded.data_count, crawl_time=excluded.crawl_time, fetched_at=excluded.fetched_at, status=excluded.status
  `);
  const clearRows = db.prepare('DELETE FROM resource_data WHERE source_code = ?');
  const insertRow = db.prepare('INSERT OR IGNORE INTO resource_data (source_code, row_idx, values_json) VALUES (?, ?, ?)');
  const tx = db.transaction((m: Record<string, unknown>, code: string, rows: unknown[][] | null) => {
    upsertMeta.run(m);
    clearRows.run(code);
    if (rows) rows.forEach((r, i) => insertRow.run(code, i, JSON.stringify(r)));
  });

  let done = 0, ok = 0, empty = 0, absent = 0, failed = 0;
  const total = todo.length;
  const startedAt = Date.now();
  /** 有界并发收割：fetch 是异步的（并发受池深约束），入库是同步事务
   *  （better-sqlite3 在单事件循环上串行执行，多 worker 回调不会交叉写）。 */
  let nextIdx = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = nextIdx;
      nextIdx += 1;
      if (i >= total) return;
      const t = todo[i];
      const snap = await fetchSnapshot(t.source_code);
      if (snap === null) {
        failed += 1;
      } else {
        tx(
          {
            source_code: t.source_code,
            title: snap.title ?? t.resource_name,
            header_json: snap.header ? JSON.stringify(snap.header) : null,
            row_count: snap.rows ? snap.rows.length : 0,
            data_count: snap.dataCount,
            crawl_time: snap.crawlTime,
            fetched_at: new Date().toISOString(),
            status: snap.status,
          },
          t.source_code,
          snap.rows,
        );
        if (snap.status === 'success') ok += 1;
        else if (snap.status === 'empty') empty += 1;
        else if (snap.status === 'absent') absent += 1;
        else failed += 1;
      }
      done += 1;
      if (done % 100 === 0 || done === total) {
        const rate = done / ((Date.now() - startedAt) / 1000);
        console.log(`[${done}/${total}] 成功 ${ok} · 空 ${empty} · 上游无表 ${absent} · 失败 ${failed} · ${rate.toFixed(1)} 份/秒`);
      }
      if (args.delayMs > 0) await sleep(args.delayMs);
    }
  }
  await Promise.all(Array.from({ length: Math.min(args.concurrency, total) }, () => worker()));
  console.log(`完成：成功 ${ok} · 空 ${empty} · 上游无表 ${absent} · 失败 ${failed}（网络类失败未入库，重跑自动补扫）`);
  db.close();
  process.exit(failed > ok ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
