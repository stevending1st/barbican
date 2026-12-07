/** 真实区域统计入库：杭州各区县 2024 年常住人口与社会消费品零售总额。
 *
 *  为什么单列这张表：resource_data 快照是「每资源几行的明细样本」，算得出「哪个区
 *  发证量大」这类分布，但算不出「哪个区消费市场大」——那是聚合层的事。统计公报的
 *  数字是官方发布的真实聚合值，正好补上这一层。
 *
 *  数据来源（全部官方公开，逐行留 URL 溯源）：
 *  - 人口：杭州市政府官网《2024年杭州市人口主要数据公报》（5‰人口变动抽样调查推算，
 *    2024年11月1日时点）：hangzhou.gov.cn/art/2025/3/11/art_1229063404_4336594.html
 *  - 社零：桐庐县统计年报简要本 2024「杭州地区交流资料」汇总表（2024年累计+同比），
 *    与杭州市府官网文章交叉印证（拱墅 1410.9、萧山 1026.87）：
 *    tonglu.gov.cn 统计年报简要本 PDF（杭州地区交流资料表十二）
 *
 *  幂等：重复执行先清后灌，不产生重复行。 */
import Database from 'better-sqlite3';
import path from 'node:path';

const DB_PATH = process.env.DEMO_DB_PATH ?? path.resolve(__dirname, '..', 'demo.db');

const POP_SOURCE = 'https://www.hangzhou.gov.cn/art/2025/3/11/art_1229063404_4336594.html（2024年杭州市人口主要数据公报）';
const RETAIL_SOURCE = 'https://www.tonglu.gov.cn/module/download/downfile.jsp?classid=0&filename=78782988efd54698b58dcf1f8e5bc40d.pdf（统计年报简要本2024·杭州地区交流资料）';

/** region | population_wan(万人) | urbanization_rate(%) | retail_sales_yi(亿元) | retail_sales_yoy(%) */
const ROWS: [string, number, number, number, number][] = [
  ['上城区', 139.8, 100.0, 1085.4, -1.9],
  ['拱墅区', 119.8, 100.0, 1410.93, 3.5],
  ['西湖区', 117.7, 97.6, 932.12, 2.9],
  ['滨江区', 55.2, 100.0, 600.14, 5.6],
  ['萧山区', 216.4, 81.9, 1026.87, 2.1],
  ['余杭区', 142.2, 75.5, 869.76, 5.3],
  ['临平区', 114.2, 89.5, 404.66, 3.2],
  ['钱塘区', 80.5, 89.5, 361.37, 6.2],
  ['富阳区', 86.1, 73.4, 456.69, 2.8],
  ['临安区', 65.6, 62.7, 261.77, 6.3],
  ['桐庐县', 46.1, 72.0, 176.71, 1.6],
  ['淳安县', 32.0, 54.3, 111.05, 1.5],
  ['建德市', 44.4, 55.0, 140.38, 3.2],
  // 合计行：便于总量校验（1262.4 万人 / 7883.82 亿元），分析时按需排除。
  ['杭州市', 1262.4, 84.8, 7883.82, 2.8],
];

function main(): void {
  const db = new Database(DB_PATH);
  db.exec(`
    CREATE TABLE IF NOT EXISTS hz_region_stats (
      region TEXT PRIMARY KEY,
      year INTEGER NOT NULL,
      population_wan REAL,
      urbanization_rate REAL,
      retail_sales_yi REAL,
      retail_sales_yoy REAL,
      population_source TEXT,
      retail_source TEXT,
      sourced_at TEXT
    );
  `);
  db.prepare('DELETE FROM hz_region_stats').run();
  const ins = db.prepare(`
    INSERT INTO hz_region_stats (region, year, population_wan, urbanization_rate, retail_sales_yi, retail_sales_yoy, population_source, retail_source, sourced_at)
    VALUES (?, 2024, ?, ?, ?, ?, ?, ?, ?)
  `);
  const sourcedAt = new Date().toISOString().slice(0, 10);
  const tx = db.transaction(() => {
    for (const [region, pop, urb, retail, yoy] of ROWS) {
      ins.run(region, pop, urb, retail, yoy, POP_SOURCE, RETAIL_SOURCE, sourcedAt);
    }
  });
  tx();
  const n = db.prepare('SELECT COUNT(*) AS n FROM hz_region_stats').get().n;
  const sumPop = db.prepare("SELECT ROUND(SUM(population_wan),1) AS s FROM hz_region_stats WHERE region != '杭州市'").get().s;
  const sumRetail = db.prepare("SELECT ROUND(SUM(retail_sales_yi),2) AS s FROM hz_region_stats WHERE region != '杭州市'").get().s;
  console.log(`hz_region_stats 就绪：${n} 行`);
  console.log(`合计校验：区县人口合计 ${sumPop} 万（公报全市 1262.4 万，差值为抽样口径与风景名胜区等）`);
  console.log(`合计校验：区县社零合计 ${sumRetail} 亿（汇总表全市 7883.82 亿，含西湖风景名胜区未单列部分）`);
  db.close();
}

main();
