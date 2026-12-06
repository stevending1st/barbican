/** 客户端配置助手（FR-103 扩展 · client-safe：零 node API、零依赖）：
 *  运行时模型配置持久化于 localStorage，随 POST /api/ask 的 llm 字段下发
 *  （per-request override，服务端零状态、免重启下次提问即生效）；
 *  主页与设置页共用，存储键与读写只在此定义一处。
 *  注意：API key 会明文存于本浏览器 localStorage——仅适用于本地演示，部署公网前须清除。 */

/** 运行时模型 override：对应 POST /api/ask 的可选 llm 字段；空串/空白视为未设置（回落服务端 env）。 */
export interface LlmOverride {
  /** mock=关键词夹具（默认）/ openai=OpenAI 兼容真实模式 */
  provider?: 'mock' | 'openai';
  model?: string;
  baseUrl?: string;
  /** 可选：留空回落服务端 env LLM_API_KEY；仅随本次请求发送，服务端不落存储。 */
  apiKey?: string;
}

export const LLM_CONFIG_STORAGE_KEY = 'barbican.llmConfig';

/** 读取配置（仅在客户端挂载/事件后调用；缺失或数据损坏返回 null）。 */
export function loadLlmOverride(): LlmOverride | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(LLM_CONFIG_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as LlmOverride;
  } catch {
    return null;
  }
}

/** 写入配置；传 null 表示恢复服务端默认（清除存储）。 */
export function saveLlmOverride(override: LlmOverride | null): void {
  if (typeof window === 'undefined') return;
  if (override) window.localStorage.setItem(LLM_CONFIG_STORAGE_KEY, JSON.stringify(override));
  else window.localStorage.removeItem(LLM_CONFIG_STORAGE_KEY);
}
