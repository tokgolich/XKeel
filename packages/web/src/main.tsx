import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App.tsx';
import { QueryCache } from './lib/cache.ts';
import { initTheme } from './lib/theme.ts';
import { CacheProvider } from './ui/hooks.tsx';

// 渲染前同步应用主题，避免首屏闪烁（严格 CSP 下不能在 index.html 内联脚本）
initTheme();
const root = document.getElementById('root');
if (!root) throw new Error('缺少 #root');
createRoot(root).render(
  <StrictMode>
    <CacheProvider cache={new QueryCache()}>
      <App />
    </CacheProvider>
  </StrictMode>,
);
