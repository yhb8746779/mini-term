import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './styles.css';

// 禁用 WebView 默认右键菜单
document.addEventListener('contextmenu', (e) => {
  e.preventDefault();
});

// 禁用 WebView 默认快捷键（F5 刷新、F7、F12 开发者工具、Ctrl+R 等）
document.addEventListener('keydown', (e) => {
  // F1-F12
  if (e.key.startsWith('F') && !isNaN(Number(e.key.slice(1)))) {
    e.preventDefault();
    return;
  }
  // Ctrl+R / Ctrl+Shift+R 刷新
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
    e.preventDefault();
    return;
  }
  // Ctrl+Shift+I 开发者工具
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'i') {
    e.preventDefault();
    return;
  }
  // Ctrl+U 查看源代码
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'u') {
    e.preventDefault();
    return;
  }
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

if (import.meta.env.VITE_MINITERM_REMOTE !== '0' && '__TAURI_INTERNALS__' in window) {
  void import('@tauri-apps/api/core').then(async ({ invoke }) => {
    if (!await invoke<boolean>('remote_available')) return;
    const { RemotePanel } = await import('./RemotePanel');
    ReactDOM.createRoot(document.body.appendChild(document.createElement('div'))).render(<RemotePanel />);
  }).catch(() => console.warn('MiniTerm Remote unavailable'));
}
