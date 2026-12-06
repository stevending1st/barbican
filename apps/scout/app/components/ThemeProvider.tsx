'use client';

/** 主题提供者（FR-101 扩展）：持有亮/暗 mode，驱动两层换肤——
 *  ① ConfigProvider algorithm 切 antd 组件配色（Card/Table/Select/Alert 等自动跟随）；
 *  ② data-theme 属性切自定义内联样式的 CSS 变量（零重渲）。
 *  初始态为 light（与 SSR 一致，避免 hydration 不匹配）；挂载后同步 localStorage
 *  （layout 的早期脚本已预置 data-theme 防闪）；setMode 写存储并应用属性，即选即生效。 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ConfigProvider, theme } from 'antd';
import { loadThemeMode, saveThemeMode, type ThemeMode } from '@/lib/theme';

interface ThemeContextValue {
  mode: ThemeMode;
  setMode: (mode: ThemeMode) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>('light');

  useEffect(() => {
    // 挂载后与存储同步（早期脚本已按存储置过 data-theme，此处仅补 React state）。
    setModeState(loadThemeMode());
  }, []);

  const setMode = useCallback((next: ThemeMode): void => {
    setModeState(next);
    saveThemeMode(next); // 写存储 + 应用 data-theme，即选即生效
  }, []);

  const value = useMemo(() => ({ mode, setMode }), [mode, setMode]);

  return (
    <ThemeContext.Provider value={value}>
      <ConfigProvider theme={{ algorithm: mode === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
        {children}
      </ConfigProvider>
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme 必须在 ThemeProvider 内使用');
  return ctx;
}
