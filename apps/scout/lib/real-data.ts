/** 域 3 真实数据面的声明（段 2 方案与段 3 规格共用）。
 *
 *  为什么单列一个模块：目录（gov_resources）只是「找数的索引」，真正的分析原料是
 *  resource_data 里的明细快照。两层数据的角色必须对模型讲清楚——否则它会退回
 *  「拿目录元数据当结论」的生成模式（2026-12-07 水果店案例的实际教训）。
 *
 *  快照的边界也要一次说透：每份资源只有爬虫抓到的几行真实明细，不是全量。
 *  模型基于快照聚合时，行数上限必须写进 caveats，不能暗示「全量分布」。 */

export const REAL_DATA_BLOCK = [
  '域 3 库中另有两层真实数据（经数据补给通道离线灌入，沙箱代码通过 DB 桥正常查询）：',
  '【明细快照层】',
  '- resource_data_meta：source_code（主键）、title、header_json（该资源明细的列名数组 JSON）、',
  '  row_count（快照数据行数）、data_count（目录登记的数据总量）、crawl_time、fetched_at、status。',
  '- resource_data：source_code、row_idx、values_json（一行的值数组 JSON，与 header_json 等长）。',
  '- 关联方式：resource_data.source_code = gov_resources.source_code。',
  '【区域统计层】',
  '- hz_region_stats：region（上城区…建德市 及合计行杭州市）、year（2024）、population_wan（常住人口，万人）、',
  '  urbanization_rate（城镇化率 %）、retail_sales_yi（社会消费品零售总额，亿元）、retail_sales_yoy（同比 %）、',
  '  population_source / retail_source（官方出处 URL）、sourced_at。聚合值来自官方统计公报，可直接用于',
  '  区域对比类结论（如消费市场规模 = 人口 × 人均社零）；合计行「杭州市」在区域排名时需排除。',
  '约束：',
  '1. 快照是真实明细样本，但每份资源通常只有几行（不是全量；data_count 才是登记总量）。',
  '   基于快照聚合的结论必须在 caveats 写明「快照仅 N 行，分布不代表全量」。',
  '2. 明细中的姓名/场所等字段可能是脱敏的（含 ****），能用于统计的是区划码、日期、',
  '   状态码、数量等结构化字段——先看 header_json 确认可用列，不要假设列存在。',
  '3. 三层角色：gov_resources 目录用于「找数与授权路线」（哪份资源、什么开放类型、如何申请）；',
  '   resource_data 快照用于「基于真实明细的聚合分析」；hz_region_stats 用于「区域级聚合对比」。',
  '   有明细或统计承载的结论优先落在真实数据上，不要再拿目录元数据（条目数/数据量）充当业务结论。',
].join('\n');
