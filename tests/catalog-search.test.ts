// 段 1.5 数据侦察回归：检索协议（编码闸/收口）与检索函数的沙箱执行。
// 三块合起来才成立：请求进得去且超限被拒、结果按不可信输入收口、
// 函数在沙箱里真的按相关度从 gov_resources 取回真实条目。
// 运行：pnpm test（经 pnpm --filter @barbican/barbican exec tsx 调用）。
// 注意：tests/ 下无 type:module，tsx 按 CJS 转译，顶层 await 不可用，故包 async 入口。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CATALOG_SEARCH_CODE, encodeCatalogSearchRequest, parseCatalogRows, renderCatalogForPrompt } from '@barbican/shared';

// 独立临时库：绝不碰 data/registry.db 与 demo.db（与 registry.test.ts 同约定）。
const dir = mkdtempSync(path.join(tmpdir(), 'barbican-catalog-'));
const dataDbPath = path.join(dir, 'data.db');

{
  const seed = new Database(dataDbPath);
  seed.exec(`CREATE TABLE gov_resources (
    seq INTEGER, resource_name TEXT, provider TEXT, region TEXT,
    open_type_desc TEXT, update_frequency TEXT, data_volume INTEGER,
    field_count INTEGER, field_list TEXT, description TEXT
  );`);
  const ins = seed.prepare(
    'INSERT INTO gov_resources (resource_name, provider, region, open_type_desc, update_frequency, data_volume, field_count, field_list, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  // 三条资源：命中面与相关度各不相同——
  // a：名称+字段+描述全命中（应排第 1，数据量也最大）
  // b：仅描述命中「外贸」（相关度低，但命中）
  // c：仅描述命中「进出口」（相关度低，数据量小，排在 b 之后）
  ins.run('外贸综合服务数据', '省商务厅', '杭州市', '无条件开放', '每日', 90000, 12, '企业名称、进出口额、商品编码', '含全省外贸企业进出口明细与商品结构，按月更新。');
  ins.run('市场监管信用信息公示', '省市场监管局', '杭州市', '无条件开放', '每日', 80000, 9, '企业名称、信用等级', '对外贸易经营者备案与信用记录查询。');
  ins.run('口岸通关时效统计', '省口岸办', '宁波市', '无条件开放', '每月', 500, 7, '口岸、通关时长、放行时间', '口岸进出口通关效率月度汇总。');
  seed.close();
}

void (async () => {
  const { createDbBridge } = await import('../apps/barbican/src/db.ts');
  const { createSandboxRunner } = await import('../apps/barbican/src/sandbox.ts');

  let pass = 0;
  const failures: string[] = [];
  const check = (name: string, cond: boolean, detail = ''): void => {
    if (cond) pass += 1;
    else failures.push(`${name}${detail ? `：${detail}` : ''}`);
  };

  // ---- 编码闸：请求形状在离开域 1 前就被钉死 ----
  check('空检索词拒绝', !encodeCatalogSearchRequest({ keywords: [] }).ok);
  check(
    '超量检索词拒绝',
    !encodeCatalogSearchRequest({ keywords: Array.from({ length: 9 }, (_, i) => `词${i}`) }).ok,
  );
  check('超长检索词拒绝', !encodeCatalogSearchRequest({ keywords: ['x'.repeat(41)] }).ok);
  const enc = encodeCatalogSearchRequest({ keywords: ['进出口', '外贸'], limit: 500 });
  check('正常请求通过', enc.ok);
  const encReq = enc.ok ? JSON.parse(enc.request) : null;
  check('limit 被夹到上限内', encReq?.limit === 60, String(encReq?.limit));
  check('检索词原样保留', Array.isArray(encReq?.keywords) && encReq.keywords.join(',') === '进出口,外贸');

  // ---- 收口：跨域回来的东西不可信 ----
  check('非数组返回空', parseCatalogRows('nope').length === 0);
  check('无资源名的行丢弃', parseCatalogRows([{ provider: 'x' }, null, 1]).length === 0);
  const truncated = parseCatalogRows([
    { resource_name: 'r', field_list: 'f'.repeat(500), description: 'd'.repeat(500), data_volume: 'n/a', field_count: null },
  ]);
  check('长文本被截断', truncated.length === 1 && truncated[0].fieldList.length === 260 && truncated[0].description.length === 180);
  check('非法数值收为 0', truncated[0].dataVolume === 0 && truncated[0].fieldCount === 0);
  check('缺省字段收为 null/空串', truncated[0].provider === null && truncated[0].fieldList.length > 0);

  // ---- 沙箱执行：真实条目按相关度回来 ----
  const bridge = createDbBridge(dataDbPath);
  const runner = await createSandboxRunner(bridge);
  let sandboxRows: unknown[] | null = null; // 沙箱原始行：提给渲染断言用（作用域出 if 块）
  const searchReq = encodeCatalogSearchRequest({ keywords: ['外贸', '进出口'], limit: 10 });
  check('检索请求可编码', searchReq.ok);
  if (searchReq.ok) {
    const run = await runner.runTask(CATALOG_SEARCH_CODE, { request: searchReq.request });
    check('检索函数执行成功', run.ok === true, run.ok ? '' : run.message);
    if (run.ok) {
      sandboxRows = run.rows;
      const rows = parseCatalogRows(run.rows);
      check('命中全部 3 条相关条目', rows.length === 3, String(rows.length));
      const first: CatalogRow | undefined = rows[0];
      check(
        '相关度排序：名称+字段+描述全命中的排第 1',
        first?.resourceName === '外贸综合服务数据',
        first?.resourceName ?? '',
      );
      check('摘录来自出口（field_list 完整回传）', first?.fieldList.includes('进出口额') === true);
      check('描述含摘录', (first?.description ?? '').includes('外贸') === true);
      const names = rows.map((r) => r.resourceName);
      check('仅描述命中的条目也在列', names.includes('市场监管信用信息公示'));
      check('数据量随行返回', first?.dataVolume === 90000);
    }

    // 空关键词在沙箱内兜底报错（编码闸已挡，这是最后一道）。
    const empty = await runner.runTask(CATALOG_SEARCH_CODE, { request: JSON.stringify({ keywords: [] }) });
    check('空检索词在沙箱内报错', empty.ok === false);
  }

  // ---- 提示词渲染：确定性翻译，AI 看到的每条都对应沙箱回来的一行 ----
  const block = renderCatalogForPrompt(parseCatalogRows(sandboxRows ?? []));
  check('渲染含条目计数', block.includes('共 3 条'));
  check('渲染含资源名', block.includes('《外贸综合服务数据》'));
  check('渲染含字段清单', block.includes('字段：'));

  bridge.close();

  console.log(`[catalog-search] 通过 ${pass} 项${failures.length ? `，失败 ${failures.length} 项` : ''}`);
  if (failures.length) {
    for (const f of failures) console.error('  ✗ ' + f);
    rmSync(dir, { recursive: true, force: true });
    process.exit(1);
  }
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
})();
