'use client';

/** 设置页（FR-103 扩展 · 运行时模型切换）：LLM 接入配置持久化于本浏览器 localStorage，
 *  随 POST /api/ask 的 llm 字段下发（per-request override，服务端零状态、免重启下次提问即生效）；
 *  留空字段回落服务端 env。API key 仅随请求发送、服务端不落存储（明文存于本机浏览器，仅本地演示）。
 *  localStorage 在 useEffect 中读取，避免 SSR/客户端首渲不一致。 */
import { useEffect, useState } from 'react';
import { Alert, Button, Card, Input, Segmented, Select, Typography } from 'antd';
import Link from 'next/link';
import { loadLlmOverride, saveLlmOverride, type LlmOverride } from '@/lib/llm-config';
import { useTheme } from '../components/ThemeProvider';
import type { ThemeMode } from '@/lib/theme';

const { Text } = Typography;
const { Password } = Input;

const PROVIDER_OPTIONS = [
  { value: '', label: '跟随服务端默认' },
  { value: 'mock', label: 'mock · 关键词夹具' },
  { value: 'openai', label: 'openai · OpenAI 兼容端点' },
];

const THEME_OPTIONS: { label: string; value: ThemeMode }[] = [
  { label: '亮色', value: 'light' },
  { label: '暗色', value: 'dark' },
];

/** DeepSeek 快速预设（官方现行端点与模型名，2026-12 核实）：base_url 官方文档不带 /v1；
 *  deepseek-flash 为现行默认模型、deepseek-v4-pro 为旗舰；旧别名 deepseek-chat/deepseek-reasoner 已弃用，不采用。 */
const DEEPSEEK_PRESET = {
  provider: 'openai' as const,
  model: 'deepseek-flash',
  baseUrl: 'https://api.deepseek.com',
};

export default function SettingsPage() {
  const [provider, setProvider] = useState(''); // '' = 跟随服务端默认（不下发该字段）
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [loaded, setLoaded] = useState(false); // 挂载后读存储，避免 hydration 不一致
  const [saved, setSaved] = useState(false);
  const { mode, setMode } = useTheme(); // 配色：ThemeProvider 上下文驱动 ConfigProvider + data-theme

  useEffect(() => {
    const stored = loadLlmOverride();
    if (stored) {
      setProvider(typeof stored.provider === 'string' ? stored.provider : '');
      setModel(typeof stored.model === 'string' ? stored.model : '');
      setBaseUrl(typeof stored.baseUrl === 'string' ? stored.baseUrl : '');
      setApiKey(typeof stored.apiKey === 'string' ? stored.apiKey : '');
    }
    setLoaded(true);
  }, []);

  const handleSave = (): void => {
    const override: LlmOverride = {};
    if (provider) override.provider = provider as 'mock' | 'openai';
    if (model.trim()) override.model = model.trim();
    if (baseUrl.trim()) override.baseUrl = baseUrl.trim();
    if (apiKey.trim()) override.apiKey = apiKey.trim();
    saveLlmOverride(Object.keys(override).length > 0 ? override : null);
    setSaved(true);
  };

  const handleReset = (): void => {
    setProvider('');
    setModel('');
    setBaseUrl('');
    setApiKey('');
    saveLlmOverride(null);
    setSaved(false);
  };

  const applyDeepSeekPreset = (): void => {
    setProvider(DEEPSEEK_PRESET.provider);
    setModel(DEEPSEEK_PRESET.model);
    setBaseUrl(DEEPSEEK_PRESET.baseUrl);
    setSaved(false); // 预设仅填充：仍需填 API key 并点保存
  };

  return (
    <div style={{ padding: 16, minHeight: '100vh', boxSizing: 'border-box', background: 'var(--bg-page)' }}>
      <div style={{ maxWidth: 640, margin: '0 auto' }}>
        <div style={{ marginBottom: 12 }}>
          <Link href="/">
            <Button type="link" style={{ padding: 0 }}>← 返回首页</Button>
          </Link>
        </div>
        <Card
          title={
            <span style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              模型设置
              <Text type="secondary" style={{ fontSize: 12, fontWeight: 'normal' }}>运行时切换大模型 · 免重启</Text>
            </span>
          }
          size="small"
        >
          {/* 快速预设不依赖 localStorage，挂载前即可渲染（SSR 可见）；点击仅填充，API key 仍须手输 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            <Text strong>快速预设</Text>
            <Button size="small" onClick={applyDeepSeekPreset}>DeepSeek</Button>
            <Text type="secondary" style={{ fontSize: 12 }}>
              一键填充 DeepSeek 端点（openai · deepseek-flash），API key 仍须手输；旗舰模型改填 deepseek-v4-pro
            </Text>
          </div>
          {!loaded ? (
            <Text type="secondary">加载配置…</Text>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <Alert
                type="info"
                showIcon
                message="配置存于本浏览器，随每次提问发送，下次提问即生效"
                description="留空字段回落服务端环境变量；API key 仅随请求发送，服务端不记录不存储（明文存于本机浏览器，仅适用于本地演示）。"
              />
              <div>
                <Text strong>服务商 provider</Text>
                <Select
                  value={provider}
                  onChange={(v) => {
                    setProvider(v);
                    setSaved(false);
                  }}
                  options={PROVIDER_OPTIONS}
                  style={{ width: '100%', marginTop: 6 }}
                />
              </div>
              <div>
                <Text strong>模型 model</Text>
                <Input
                  value={model}
                  onChange={(e) => {
                    setModel(e.target.value);
                    setSaved(false);
                  }}
                  placeholder="留空则用服务端 LLM_MODEL（mock 模式下被忽略）"
                  style={{ marginTop: 6 }}
                />
              </div>
              <div>
                <Text strong>端点 base URL</Text>
                <Input
                  value={baseUrl}
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    setSaved(false);
                  }}
                  placeholder="留空则用服务端 LLM_BASE_URL（默认 OpenAI 官方）"
                  style={{ marginTop: 6 }}
                />
              </div>
              <div>
                <Text strong>API key</Text>
                <Password
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setSaved(false);
                  }}
                  placeholder="留空则用服务端 LLM_API_KEY"
                  style={{ marginTop: 6 }}
                />
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <Button type="primary" onClick={handleSave}>保存</Button>
                <Button onClick={handleReset}>恢复服务端默认</Button>
                {saved ? (
                  <Text type="success" style={{ fontSize: 12 }}>已保存——回主页提问即生效</Text>
                ) : null}
              </div>
            </div>
          )}
        </Card>
        <Card
          title={
            <span style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              配色方案
              <Text type="secondary" style={{ fontSize: 12, fontWeight: 'normal' }}>亮 / 暗两套 · 即选即生效</Text>
            </span>
          }
          size="small"
          style={{ marginTop: 12 }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <Segmented value={mode} options={THEME_OPTIONS} onChange={(v) => setMode(v)} />
            <Text type="secondary" style={{ fontSize: 12 }}>
              存于本浏览器（与模型设置同），刷新后保持；中间代码编辑器同样跟随方案（亮/暗两套编辑器变量）。
            </Text>
          </div>
        </Card>
      </div>
    </div>
  );
}
