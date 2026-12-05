import { DOMAINS, DOMAIN_LABELS, LIMITS } from '@barbican/shared';

// 域 1「斥候」骨架页。对话式界面（FR-401~404）与生成链路（FR-101~105）在 M4/M5 落地。
// 此页同时验证 shared 包 → scout 的 workspace 接线。
export default function Home() {
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: '2rem', maxWidth: 720 }}>
      <h1>瓮城 · 斥候骨架</h1>
      <p>域 1（外网/不可信）——pnpm workspace 与三域骨架已就绪，等待生成链路接入。</p>
      <ul>
        {DOMAINS.map((d) => (
          <li key={d}>
            {DOMAIN_LABELS[d]}（{d}）
          </li>
        ))}
      </ul>
      <p>
        超时熔断 {LIMITS.execTimeoutMs}ms · 行数上限 {LIMITS.maxResultRows} · 轮询间隔{' '}
        {LIMITS.pollIntervalMs}ms
      </p>
    </main>
  );
}