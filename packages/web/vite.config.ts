import { defineConfig } from 'vite';

// 不用 @vitejs/plugin-react（Web 控制台设计 §4）：Vite 自带的 TSX 编译即可，只损失热刷新。
export default defineConfig({
  root: import.meta.dirname,
  base: '/',
  oxc: { jsx: { runtime: 'automatic' } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    // 严格 CSP（script-src 'self'）下不允许内联脚本：关掉模块预加载 polyfill 的内联注入
    modulePreload: { polyfill: false },
  },
});
