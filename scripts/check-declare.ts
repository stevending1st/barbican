/** 真实模型路径的声明质量体检（FR-602 真实路径验收）。
 *
 *  mock 永远给规矩的声明，所以"声明质量"在 mock 下根本测不出来：实测能看到的 6 个方案、
 *  11/11 可落地，都是夹具的功劳。真实模型会给出别的形态——一次 9 个方案、重名方案、
 *  忘写「能算出什么」、以及最常见的：**用词不在地名词表里**。
 *
 *  最后这一条尤其危险：目录里只有「金额」「进出口总额」，模型写「报关金额」，
 *  探针恒零命中，裁决显示"字段证据不齐"——用户读到的是"数据没有"，真实原因是"词不对"。
 *  两者在证据层面同构、无法自动区分，所以本脚本不假装能分辨，而是把每个词的命中数
 *  摆出来，让人一眼看出是哪种。
 *
 *  用法（先让斥候/城门/瓮城在线，探针要走完整闸门）：
 *    LLM_PROVIDER=openai LLM_API_KEY=sk-... LLM_MODEL=gpt-4o-mini \
 *      pnpm --filter @barbican/barbican exec tsx ../../scripts/check-declare.ts "我是进口商，哪个地方的生意好做？"
 *
 *  退出码：0 = 声明可用且裁决完成；1 = 声明不可用（含探针失败）。 */
import Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { assessFeasibility, encodeProbeRequest } from '@barbican/shared';
import { resolveRepoRoot } from '@barbican/shared/node';
import type { IntentSpec } from '@barbican/shared';
import { declarePlanSet, runProbe } from '../apps/scout/lib/feasibility.ts';
import { resolveLlm } from '../apps/scout/lib/llm.ts';

/** 终端对齐用（中日韩字符按两格算）。 */
const pad = (s: string, n: number): string => s + ' '.repeat(Math.max(0, n - [...s].length * 2));

/** 补齐斥候的环境变量。Next 会自动加载 `.env.local`，命令行不会——不补的话
 *  探针会在签名那一步报「缺少 SCOUT_PRIVATE_KEY_PATH」，看着像链路坏了，其实只是没读配置。 */
function loadScoutEnv(): void {
  const file = path.join(resolveRepoRoot(), 'apps/scout/.env.local');
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    const [, key, value] = m;
    if (!process.env[key]) process.env[key] = value.trim();
  }
}

async function main(): Promise<number> {
  loadScoutEnv();
  const question = process.argv.slice(2).join(' ').trim();
  if (!question) {
    console.error('用法：check-declare.ts "用户问题"');
    return 1;
  }

  const llm = resolveLlm();
  console.log(`提供方：${llm.provider}${llm.model ? ` · 模型 ${llm.model}` : ''}`);
  if (llm.provider === 'mock') {
    console.log('⚠ 当前是 mock：以下声明来自关键词夹具，不代表真实模型质量。体检真实路径须设 LLM_PROVIDER=openai。');
  }

  const intent: IntentSpec = {
    id: 'intent-check',
    raw: question,
    subject: { kind: 'region', identityFactors: [] },
    objective: question,
    outputForm: 'ranking',
    usage: 'internal-decision',
    constraints: [],
  };

  const declaration = await declarePlanSet(question);
  if (declaration.notes.length) {
    console.log('\n方案集收口改动：');
    for (const n of declaration.notes) console.log(`  · ${n}`);
  }
  if (!declaration.planSet) {
    console.log(`\n✗ 声明不可用：${declaration.reason ?? '模型未拆出任何方案'}`);
    return 1;
  }

  const { keywords, plans } = declaration.planSet;
  console.log(`\n领域词 ${keywords.length} 个 · 方案 ${plans.length} 个`);

  // 逐词查目录：本脚本的核心——把"词在不在"和"数据有没有"分开摆出来。
  const db = new Database(path.join(resolveRepoRoot(), 'demo.db'), { readonly: true });
  const countName = db.prepare('SELECT COUNT(*) AS c FROM gov_resources WHERE resource_name LIKE ?');
  const countField = db.prepare('SELECT COUNT(*) AS c FROM gov_resources WHERE field_list LIKE ?');
  const hitsOf = (word: string): { name: number; field: number } => ({
    name: Number((countName.get(`%${word}%`) as { c: number }).c),
    field: Number((countField.get(`%${word}%`) as { c: number }).c),
  });

  const deadWords: string[] = [];

  console.log('\n领域词命中（resource_name）：');
  for (const k of keywords) {
    const h = hitsOf(k);
    if (h.name === 0) deadWords.push(k);
    console.log(`  ${pad(k, 16)} 资源名 ${String(h.name).padStart(5)} 条${h.name === 0 ? '  ← 目录里没有这个说法' : ''}`);
  }

  console.log('\n字段证据词命中（field_list）：');
  for (const p of plans) {
    console.log(`  [${p.plan}]${p.trend ? ' · 趋势类' : ''}`);
    p.need.forEach((group, gi) => {
      const parts = group.map((w) => {
        const h = hitsOf(w);
        if (h.field === 0 && h.name === 0) deadWords.push(w);
        return `${w}(${h.field})`;
      });
      console.log(`    组${gi + 1}: ${parts.join('  ')}`);
    });
  }

  if (deadWords.length) {
    console.log(`\n⚠ ${deadWords.length} 个词在目录中零命中：${[...new Set(deadWords)].join('、')}`);
    console.log('  这些词会让探针恒零命中 → 裁决显示"字段证据不齐"。两种可能无法自动区分：');
    console.log('  ① 目录里确实没有这类数据；② 只是说法不同（应改用地名词表里的写法）。');
  }

  const encoded = encodeProbeRequest(declaration.planSet);
  if (!encoded.ok) {
    console.log(`\n✗ 方案集不可用：${encoded.reason}`);
    return 1;
  }
  console.log(`\n方案集大小 ${encoded.request.length} 字符（上限 4000）· 投递探针…`);

  const probe = await runProbe(encoded.request);
  if (!probe.ok) {
    console.log(`✗ 探针未完成：${probe.reason}`);
    return 1;
  }

  const verdict = assessFeasibility({
    intent,
    planSet: declaration.planSet,
    rows: probe.rows,
    probed: true,
    declarationNotes: declaration.notes,
  });
  console.log(
    `\n裁决：${verdict.decision} · 数据支撑 ${verdict.scores.dataSupport} · 覆盖 ${verdict.coverageRatio.toFixed(2)} · 合规风险 ${verdict.scores.complianceRisk}`,
  );
  for (const p of verdict.plans ?? []) {
    const gap = p.missing.length ? `缺 ${p.missing.join('、')}` : '无缺口';
    const block = p.blockers.length ? ` 阻断 ${p.blockers.map((b) => b.kind).join(',')}` : '';
    console.log(`  ${pad(p.plan, 20)} 可落地 ${p.landableRegions}/${p.regions} · ${gap}${block}`);
  }
  console.log(`\n探针行数 ${probe.rows.length}（每方案每地区一行；0 行说明投递或执行异常）`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    console.error('体检脚本异常：', err instanceof Error ? err.message : err);
    process.exit(1);
  });
