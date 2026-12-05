import './globals.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: '瓮城 · 斥候',
  description: '让 AI 的代码进得来，让企业的数据出不去 —— 域 1（外网/不可信）骨架',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}