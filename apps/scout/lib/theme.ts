/** 主题基础设施（FR-101 扩展 · client-safe：零 node API、零依赖）：
 *  亮/暗两套配色方案（ThemeMode），持久化于 localStorage；ThemeProvider 与设置页共用，
 *  存储键与读写只在此定义一处。EARLY_THEME_SCRIPT 供 layout body 顶部内联：
 *  首绘前读取存储并预置 data-theme，避免暗色用户刷新时白闪。 */

export type ThemeMode = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'barbican.theme';

/** 读取当前配色（仅在客户端挂载/事件后调用；缺失或损坏返回 'light'）。 */
export function loadThemeMode(): ThemeMode {
  if (typeof window === 'undefined') return 'light';
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/** 应用 data-theme 属性：dark 置属性、light 移除（亮色即 CSS :root 默认值）。 */
export function applyThemeMode(mode: ThemeMode): void {
  if (typeof document === 'undefined') return;
  if (mode === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  else document.documentElement.removeAttribute('data-theme');
}

/** 写入配色并立即应用（设置页即选即生效）。 */
export function saveThemeMode(mode: ThemeMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    /* 存储不可用时静默忽略 */
  }
  applyThemeMode(mode);
}

/** 防闪内联脚本源（纯字符串，不涉及 hydration 状态）；只处理暗色，亮色为默认无需属性。 */
export const EARLY_THEME_SCRIPT = `try{if(localStorage.getItem('${THEME_STORAGE_KEY}')==='dark'){document.documentElement.setAttribute('data-theme','dark')}}catch(e){}`;
