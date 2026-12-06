// antd v5 官方 React 19 兼容补丁（unstableSetRender → createRoot）；须在 antd 组件渲染前加载。
import '@ant-design/v5-patch-for-react-19';
import './globals.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { EARLY_THEME_SCRIPT } from '@/lib/theme';
import { ThemeProvider } from './components/ThemeProvider';

export const metadata: Metadata = {
  title: '瓮城 · 斥候',
  description: '让 AI 的代码进得来，让企业的数据出不去 —— 域 1（外网/不可信）骨架',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        {/* 防闪：首绘前读取主题存储并预置 data-theme（暗色用户不白闪；亮色为 CSS 默认值）。 */}
        <script dangerouslySetInnerHTML={{ __html: EARLY_THEME_SCRIPT }} />
        <ThemeProvider>{children}</ThemeProvider>
      </body>
    </html>
  );
}