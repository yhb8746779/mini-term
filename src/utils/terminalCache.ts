/**
 * 终端实例缓存：在 React 组件卸载/重新挂载期间保持 xterm.js Terminal 存活。
 *
 * 问题：分屏操作导致 SplitLayout 从 leaf 变为 split 节点，React 会卸载旧的
 * TerminalInstance 并重建新的，xterm.js 实例被 dispose，终端内容丢失。
 *
 * 方案：Terminal 实例按 ptyId 缓存。组件 mount 时附着 wrapper 到容器，
 * unmount 时仅分离 wrapper，不销毁 Terminal。仅在面板真正关闭时调用 dispose。
 */

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { readText, readImage, writeText } from '@tauri-apps/plugin-clipboard-manager';
import { useAppStore, findPaneByPty } from '../store';
import type { PtyOutputPayload, AiProvider, SshImageBridgeConfig } from '../types';
import { getResolvedTheme } from './themeManager';
import { createPtyWriteQueue } from './ptyWriteQueue';
import { showErrorToast } from './errorToast';
import { selectedSshImageBridges } from './sshImageBridges';

export interface CachedTerminal {
  term: Terminal;
  fitAddon: FitAddon;
  wrapper: HTMLDivElement;
}

interface CachedEntry extends CachedTerminal {
  cleanup: () => void;
  renderer: 'webgl' | 'dom';
  webglAddon?: WebglAddon;
  outputDiag: {
    writes: number;
    bytes: number;
    maxChunk: number;
    lastLogAt: number;
  };
  // 上一次 cols/rows 漂移检测的时间戳。pty-output 节流到每 500ms 检查一次，
  // 兜底 ResizeObserver 漏触发导致的 fit 不一致（窗口最小化还原、DPI 变化、
  // Allotment 过渡期 fit 算错等场景）。
  lastDriftCheckAt: number;
}

export const DARK_TERMINAL_THEME = {
  background: '#100f0d',
  foreground: '#d8d4cc',
  cursor: '#c8805a',
  cursorAccent: '#100f0d',
  selectionBackground: '#c8805a30',
  selectionForeground: '#e5e0d8',
  black: '#2a2824',
  red: '#d4605a',
  green: '#6bb87a',
  yellow: '#d4a84a',
  blue: '#6896c8',
  magenta: '#b08cd4',
  cyan: '#7dcfb8',
  white: '#d8d4cc',
  brightBlack: '#5c5850',
  brightRed: '#e07060',
  brightGreen: '#80d090',
  brightYellow: '#e0b860',
  brightBlue: '#80aad8',
  brightMagenta: '#c0a0e0',
  brightCyan: '#90e0c8',
  brightWhite: '#e5e0d8',
};

export const LIGHT_TERMINAL_THEME = {
  background: '#fafafa',
  foreground: '#1a1a1a',
  cursor: '#b06830',
  cursorAccent: '#fafafa',
  selectionBackground: '#b0683030',
  selectionForeground: '#1a1a1a',
  black: '#1a1a1a',
  red: '#c0392b',
  green: '#2d8a46',
  yellow: '#b08620',
  blue: '#2860a0',
  magenta: '#8a5cb8',
  cyan: '#1a8a6a',
  white: '#808080',
  brightBlack: '#666666',
  brightRed: '#e04030',
  brightGreen: '#38a058',
  brightYellow: '#c89830',
  brightBlue: '#3870b8',
  brightMagenta: '#a070d0',
  brightCyan: '#28a080',
  brightWhite: '#a0a0a0',
};

export function getTerminalTheme(terminalFollowTheme: boolean): typeof DARK_TERMINAL_THEME {
  if (terminalFollowTheme && getResolvedTheme() === 'light') {
    return LIGHT_TERMINAL_THEME;
  }
  return DARK_TERMINAL_THEME;
}

const cache = new Map<number, CachedEntry>();

// AI PTY 标记：FileTree/GitHistory 等高频订阅者据此跳过 AI 会话的输出，避免无意义的正则匹配
const aiPtyIds = new Set<number>();
const aiPtyProviders = new Map<number, AiProvider>();
const aiPtyClearTimers = new Map<number, ReturnType<typeof setTimeout>>();
const AI_PTY_CLEAR_GRACE_MS = 15000;

export function markAiPty(ptyId: number, isAi: boolean, provider?: AiProvider): void {
  const clearTimer = aiPtyClearTimers.get(ptyId);
  if (clearTimer) {
    clearTimeout(clearTimer);
    aiPtyClearTimers.delete(ptyId);
  }

  if (isAi) {
    aiPtyIds.add(ptyId);
    if (provider) {
      aiPtyProviders.set(ptyId, provider);
    }
    return;
  }

  // macOS 上 hook / monitor 偶发抖动会把 Claude/Codex pane 短暂打回 idle。
  // 对图片/截图粘贴保留一小段缓冲，避免能力在会话仍存活时瞬间失效。
  aiPtyClearTimers.set(ptyId, setTimeout(() => {
    aiPtyIds.delete(ptyId);
    aiPtyProviders.delete(ptyId);
    aiPtyClearTimers.delete(ptyId);
  }, AI_PTY_CLEAR_GRACE_MS));
}

export function clearAiPty(ptyId: number): void {
  const clearTimer = aiPtyClearTimers.get(ptyId);
  if (clearTimer) {
    clearTimeout(clearTimer);
    aiPtyClearTimers.delete(ptyId);
  }
  aiPtyIds.delete(ptyId);
  aiPtyProviders.delete(ptyId);
}

export function isAiPty(ptyId: number): boolean {
  return aiPtyIds.has(ptyId);
}

interface RemoteTap {
  local(id: number): void;
  output(id: number, data: string): void;
  resize(id: number): void;
  exit(id: number): void;
}

let tap: RemoteTap | undefined;
export function attachRemoteTap(next: RemoteTap) {
  tap = next;
  return queueWrite;
}

function enqueuePtyWrite(ptyId: number, data: string) {
  tap?.local(ptyId);
  return queueWrite(ptyId, data);
}

const queueWrite = createPtyWriteQueue((ptyId, data) =>
  invoke('write_pty', { ptyId, data })
);

// ── 诊断开关 & 日志 ─────────────────────────────────────────────────────────
// 用法：DevTools Console → localStorage.setItem('mini-term-debug', '1')
//       调试完 → localStorage.removeItem('mini-term-debug')
const TERM_DEBUG = localStorage.getItem('mini-term-debug') === '1';
const FORCE_DISABLE_WEBGL = localStorage.getItem('mini-term-disable-webgl') === '1';
const FORCE_MONO_ONLY = localStorage.getItem('mini-term-mono-only') === '1';
const UTF8_ENCODER = new TextEncoder();
const REMOTE_STATUS_OSC = 777;
const REMOTE_STATUS_PREFIX = 'miniterm;';
const REMOTE_STATUS_MAX_ENCODED = 16 * 1024;
let snapshotListenerInstalled = false;

interface RemoteStatusPayload {
  v: 1;
  event: string;
  status: 'idle' | 'ai-complete' | 'ai-thinking' | 'ai-generating' | 'ai-awaiting-input';
  provider: AiProvider;
  sessionId?: string | null;
  seq?: number;
  timestamp?: number;
}

const REMOTE_STATUS_EVENTS = new Set([
  'PreInvocation', 'PostInvocation', 'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'Stop', 'PermissionRequest', 'Elicitation', 'Notification', 'SubagentStart',
  'SubagentStop', 'PreCompact', 'PostCompact', 'BeforeAgent',
  'BeforeToolSelection', 'BeforeTool', 'AfterModel', 'AfterAgent',
]);
const REMOTE_STATUS_VALUES = new Set([
  'idle', 'ai-complete', 'ai-thinking', 'ai-generating', 'ai-awaiting-input',
]);
const REMOTE_STATUS_PROVIDERS = new Set(['claude', 'codex', 'antigravity', 'gemini', 'grok']);

function parseRemoteStatusOsc(data: string): RemoteStatusPayload | null {
  if (!data.startsWith(REMOTE_STATUS_PREFIX)) return null;
  const encoded = data.slice(REMOTE_STATUS_PREFIX.length);
  if (!encoded || encoded.length > REMOTE_STATUS_MAX_ENCODED || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    if (bytes.byteLength > 8 * 1024) return null;
    const value = JSON.parse(new TextDecoder().decode(bytes)) as Partial<RemoteStatusPayload>;
    if (value.v !== 1 || typeof value.event !== 'string' || !REMOTE_STATUS_EVENTS.has(value.event)) return null;
    if (typeof value.status !== 'string' || !REMOTE_STATUS_VALUES.has(value.status)) return null;
    if (typeof value.provider !== 'string' || !REMOTE_STATUS_PROVIDERS.has(value.provider)) return null;
    if (value.sessionId !== undefined && value.sessionId !== null && (typeof value.sessionId !== 'string' || value.sessionId.length === 0 || value.sessionId.length > 256 || !/^[!-~]+$/.test(value.sessionId))) return null;
    if (value.seq !== undefined && (!Number.isSafeInteger(value.seq) || value.seq < 0)) return null;
    if (value.timestamp !== undefined && (!Number.isSafeInteger(value.timestamp) || value.timestamp < 0)) return null;
    return value as RemoteStatusPayload;
  } catch {
    return null;
  }
}

function debugTerm(scope: string, payload: Record<string, unknown>) {
  if (!TERM_DEBUG) return;
  console.info(`[mini-term-debug] ${scope}`, payload);
}

function logTerminalPerf(scope: string, details: string): void {
  invoke('log_perf_from_frontend', { scope, details }).catch(() => {});
}

function shouldDisableWebgl(): boolean {
  return FORCE_DISABLE_WEBGL || (useAppStore.getState().config.terminalDisableWebgl ?? false);
}

function loadWebglRenderer(term: Terminal, ptyId: number): WebglAddon | null {
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => {
      debugTerm('terminal:webgl_context_loss', { ptyId });
      logTerminalPerf('terminal_webgl_context_loss', `pty_id=${ptyId}`);
      webgl.dispose();
      const cached = cache.get(ptyId);
      if (cached) {
        cached.renderer = 'dom';
        cached.webglAddon = undefined;
      }
      term.refresh(0, Math.max(term.rows - 1, 0));
    });
    term.loadAddon(webgl);
    debugTerm('terminal:webgl_loaded', { ptyId });
    return webgl;
  } catch (err) {
    debugTerm('terminal:webgl_failed', { ptyId, error: String(err) });
    logTerminalPerf('terminal_webgl_failed', `pty_id=${ptyId} | error=${String(err)}`);
    return null;
  }
}

function installSnapshotListener(): void {
  if (snapshotListenerInstalled || typeof window === 'undefined') return;
  snapshotListenerInstalled = true;

  window.addEventListener('mini-term-terminal-snapshot', (event) => {
    const reason = event instanceof CustomEvent ? event.detail?.reason ?? 'unknown' : 'unknown';
    const cfg = useAppStore.getState().config;
    if (cache.size === 0) {
      logTerminalPerf('terminal_snapshot', `reason=${reason} | terminals=0`);
      return;
    }

    for (const [ptyId, entry] of cache.entries()) {
      const wrapperRect = entry.wrapper.getBoundingClientRect();
      const mounted = document.body.contains(entry.wrapper);
      logTerminalPerf(
        'terminal_snapshot',
        [
          `reason=${reason}`,
          `pty_id=${ptyId}`,
          `renderer=${entry.renderer}`,
          `mounted=${mounted}`,
          `cols=${entry.term.cols}`,
          `rows=${entry.term.rows}`,
          `wrapper=${Math.round(wrapperRect.width)}x${Math.round(wrapperRect.height)}`,
          `client=${entry.wrapper.clientWidth}x${entry.wrapper.clientHeight}`,
          `font_size=${entry.term.options.fontSize}`,
          `font_family=${String(entry.term.options.fontFamily).replace(/\|/g, '/')}`,
          `line_height=${entry.term.options.lineHeight}`,
          `config_disable_webgl=${cfg.terminalDisableWebgl ?? false}`,
          `local_disable_webgl=${FORCE_DISABLE_WEBGL}`,
        ].join(' | '),
      );
    }
  });
}

// 字体栈策略：
//   1) 主字体（preset 决定）放在最前，xterm 首次测量 cell-width 一定命中 Latin 等宽字体，
//      避免回退到 CJK 全角字体（PingFang SC 等）导致 cell 偏宽的"丑字距"现象。
//   2) 系统等宽兜底：mac 优先 SFMono/Menlo、Win 优先 Consolas、Linux 优先 Liberation Mono。
//   3) Nerd Font 兜底层：覆盖 Powerline/Devicons/Codicons 等 PUA 区图标
//      （U+E000-U+F8FF, U+F0000+），用于 Powerlevel10k、claude/codex 状态栏等。
//   4) CJK 回退字体放在最后，仅在遇到中文时生效，不参与 cell-width 测量。
const SYSTEM_MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Cascadia Code', 'JetBrains Mono', 'Liberation Mono'";
const NERD_FONTS = "'JetBrainsMono Nerd Font Mono', 'JetBrainsMonoNL Nerd Font Mono', 'JetBrainsMono Nerd Font', 'MesloLGS NF', 'FiraCode Nerd Font Mono', 'Hack Nerd Font Mono', 'CaskaydiaCove Nerd Font Mono', 'Symbols Nerd Font Mono'";
const CJK_FALLBACK = "'PingFang SC', 'Hiragino Sans GB', 'Noto Sans Mono CJK SC', 'Microsoft YaHei Mono'";

/** preset → 主字体（CSS family list 片段），不含 fallback */
const FONT_PRESET_HEADS: Record<string, string> = {
  system: '', // 不加额外主字体，直接走系统等宽栈
  'cascadia-mono': "'Cascadia Mono', 'Cascadia Code'",
  'cascadia-code': "'Cascadia Code', 'Cascadia Mono'",
  'jetbrains-mono': "'JetBrains Mono'",
  'jetbrains-mono-nf': "'JetBrainsMono Nerd Font Mono', 'JetBrainsMono Nerd Font'",
  'fira-code': "'Fira Code', 'FiraCode Nerd Font Mono'",
  'fira-mono': "'Fira Mono'",
  'meslo-nf': "'MesloLGS NF', 'Meslo LG M'",
  'hack': "'Hack', 'Hack Nerd Font Mono'",
  'source-code-pro': "'Source Code Pro'",
  'ibm-plex-mono': "'IBM Plex Mono'",
  'consolas': "Consolas",
  'menlo': "Menlo",
  'sf-mono': "'SF Mono', SFMono-Regular",
};

export const FONT_PRESET_OPTIONS: { value: string; label: string }[] = [
  { value: 'system', label: '系统默认（跨平台）' },
  { value: 'cascadia-mono', label: 'Cascadia Mono（Windows Terminal 默认）' },
  { value: 'cascadia-code', label: 'Cascadia Code（连字版）' },
  { value: 'jetbrains-mono', label: 'JetBrains Mono' },
  { value: 'jetbrains-mono-nf', label: 'JetBrainsMono Nerd Font' },
  { value: 'fira-code', label: 'Fira Code' },
  { value: 'fira-mono', label: 'Fira Mono' },
  { value: 'meslo-nf', label: 'MesloLGS NF' },
  { value: 'hack', label: 'Hack' },
  { value: 'source-code-pro', label: 'Source Code Pro' },
  { value: 'ibm-plex-mono', label: 'IBM Plex Mono' },
  { value: 'consolas', label: 'Consolas' },
  { value: 'menlo', label: 'Menlo（macOS）' },
  { value: 'sf-mono', label: 'SF Mono（macOS）' },
  { value: 'custom', label: '自定义…' },
];

/** 解析最终 fontFamily，组装 [head, system_mono, nerd, cjk?, monospace] */
export function resolveFontFamily(preset?: string, custom?: string): string {
  const key = preset ?? 'system';
  let head = '';
  if (key === 'custom') {
    const c = (custom ?? '').trim();
    if (c) {
      // 用户输入按逗号切分，自动加单引号（多字未加引号时）
      head = c.split(',').map(s => {
        const t = s.trim().replace(/^['"]|['"]$/g, '');
        if (!t) return '';
        return /\s/.test(t) && !/^['"]/.test(t) ? `'${t}'` : t;
      }).filter(Boolean).join(', ');
    }
  } else {
    head = FONT_PRESET_HEADS[key] ?? '';
  }

  const parts: string[] = [];
  if (head) parts.push(head);
  parts.push(SYSTEM_MONO);
  parts.push(NERD_FONTS);
  if (!FORCE_MONO_ONLY) parts.push(CJK_FALLBACK);
  parts.push('monospace');
  return parts.join(', ');
}

export function getOrCreateTerminal(ptyId: number): CachedTerminal {
  const existing = cache.get(ptyId);
  if (existing) return existing;
  installSnapshotListener();

  // 创建 wrapper 容器，xterm.js 会在其中渲染
  const wrapper = document.createElement('div');
  wrapper.style.width = '100%';
  wrapper.style.height = '100%';

  const cfg = useAppStore.getState().config;
  const fontFamily = resolveFontFamily(cfg.terminalFontPreset, cfg.terminalCustomFontFamily);

  const term = new Terminal({
    fontSize: cfg.terminalFontSize ?? 14,
    // CJK 备用字体：PingFang SC（macOS）/ Noto Sans Mono CJK SC（Linux）/ Microsoft YaHei（Windows）
    // 确保中文字符有合适的字形，避免宽度计算与实际渲染不一致导致乱码
    fontFamily,
    fontWeight: '400',
    fontWeightBold: '600',
    cursorBlink: true,
    cursorStyle: 'bar',
    cursorWidth: 2,
    scrollback: 100000,
    letterSpacing: 0,
    lineHeight: 1.35,
    theme: getTerminalTheme(useAppStore.getState().config.terminalFollowTheme ?? true),
  });

  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);

  // 拦截 CSI 3J (ED3 - Erase Saved Lines)：保留 scrollback 缓冲区。
  // codex/claude 等 TUI 应用在主缓冲区周期性发送此序列清空滚动历史，
  // 导致用户向上滚动时看不到之前的对话内容。返回 true 让 xterm.js
  // 跳过默认（清空 scrollback）行为；其余 Ps 值（0/1/2）走默认逻辑。
  term.parser.registerCsiHandler({ final: 'J' }, (params) => params[0] === 3);

  // 拦截 alternate screen 切换（DECSET/DECRST 47, 1047, 1049）：
  // 阻止 TUI 程序进入备用缓冲区，让所有输出留在主缓冲区，
  // 保持 scrollback 和滚动条可用。codex 等 TUI 的清屏/重绘
  // 仅影响可视区域，scrollback 历史不受影响。
  const isAltScreenMode = (p: number | number[]) => {
    const v = typeof p === 'number' ? p : p[0];
    return v === 47 || v === 1047 || v === 1049;
  };
  term.parser.registerCsiHandler({ final: 'h', prefix: '?' }, (params) =>
    params.some(isAltScreenMode));
  term.parser.registerCsiHandler({ final: 'l', prefix: '?' }, (params) =>
    params.some(isAltScreenMode));

  // 远端 Hook 通过 SSH/WSL PTY 输出私有 OSC 777。handler 返回 true 会消费该帧，
  // 因而状态元数据不会显示在终端或进入 scrollback。ptyId 始终取当前本地实例。
  const remoteStatusDisp = term.parser.registerOscHandler(REMOTE_STATUS_OSC, (data) => {
    if (!data.startsWith(REMOTE_STATUS_PREFIX)) return false;
    const payload = parseRemoteStatusOsc(data);
    if (payload) {
      invoke<boolean>('report_remote_ai_status', { ptyId, payload }).catch((error) => {
        debugTerm('remote-status:report-failed', { ptyId, error: String(error) });
      });
    } else {
      debugTerm('remote-status:rejected', { ptyId, encodedLength: data.length });
    }
    return true;
  });

  term.open(wrapper);

  // Unicode 11 addon：修正 CJK / Emoji 双宽字符的列宽计算，避免中文乱码
  try {
    const unicode11 = new Unicode11Addon();
    term.loadAddon(unicode11);
    term.unicode.activeVersion = '11';
  } catch {
    // Unicode 11 不支持
  }

  // WebGL 渲染；禁用或加载失败时使用 xterm 默认 DOM 渲染器。
  let renderer: CachedEntry['renderer'] = 'dom';
  let webglAddon: WebglAddon | undefined;
  const webglDisabled = shouldDisableWebgl();
  if (webglDisabled) {
    debugTerm('terminal:webgl_skipped', { ptyId, reason: FORCE_DISABLE_WEBGL ? 'localStorage' : 'config' });
  } else {
    const loaded = loadWebglRenderer(term, ptyId);
    if (loaded) {
      renderer = 'webgl';
      webglAddon = loaded;
    }
  }

  debugTerm('terminal:create', {
    ptyId,
    fontFamily: term.options.fontFamily,
    fontSize: term.options.fontSize,
    lineHeight: term.options.lineHeight,
    letterSpacing: term.options.letterSpacing,
    renderer,
    webglDisabled,
    monoOnly: FORCE_MONO_ONLY,
  });
  logTerminalPerf(
    'terminal_create',
    [
      `pty_id=${ptyId}`,
      `renderer=${renderer}`,
      `webgl_disabled=${webglDisabled}`,
      `font_size=${term.options.fontSize}`,
      `line_height=${term.options.lineHeight}`,
      `font_family=${String(term.options.fontFamily).replace(/\|/g, '/')}`,
    ].join(' | '),
  );

  // 字体加载稳定兜底：首次测量 cell-width 可能发生在字体还没完全就绪时，
  // xterm/WebGL 会把测到的（偏大的）cell 尺寸烧进纹理图集，造成字符间距突兀。
  // document.fonts.ready 在所有 @font-face 解析完成后触发；此时再跑一次
  // fit + refresh，WebGL 纹理图集会按当前生效的字体重建，字距恢复正常。
  if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) {
    document.fonts.ready
      .then(() => {
        try {
          fitAddon.fit();
          term.refresh(0, Math.max(term.rows - 1, 0));
          invoke('resize_pty', { ptyId, cols: term.cols, rows: term.rows }).catch(() => {});
        } catch {
          // terminal 可能已被 dispose（pty 关闭）；忽略
        }
      })
      .catch(() => {});
  }

  // 剪贴板快捷键 + macOS WKWebView Ctrl 键修复
  // macOS 的 WKWebView 对 Ctrl+A/E/K/U/W 等有系统级文本编辑绑定（继承自 NeXTSTEP），
  // 会在 OS 层面干扰 xterm.js 隐藏 textarea 的输入，导致这些控制字符无法正确送到 PTY。
  // 系统 Terminal.app 是原生应用不受影响，但 Mini-Term 需要显式拦截并手动发送。
  const MACOS_CTRL_MAP: Partial<Record<string, string>> = {
    KeyA: '\x01', KeyB: '\x02', KeyE: '\x05', KeyF: '\x06',
    KeyK: '\x0b', KeyL: '\x0c', KeyN: '\x0e', KeyP: '\x10',
    KeyU: '\x15', KeyW: '\x17', KeyY: '\x19',
  };
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
      e.preventDefault();
      void copyTerminalSelection(ptyId);
      return false;
    }
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') {
      e.preventDefault();
      void pasteToTerminal(ptyId);
      return false;
    }
    // Ctrl+Shift+R：手动强制 refit + refresh。
    // 自动 drift 检测兜不住时（比如 WebGL 字形图集偏移没触发尺寸变化）的逃生口。
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyR') {
      e.preventDefault();
      try {
        fitAddon.fit();
        term.refresh(0, Math.max(term.rows - 1, 0));
        invoke('resize_pty', { ptyId, cols: term.cols, rows: term.rows }).catch(() => {});
        logTerminalPerf('terminal_manual_refit', `pty_id=${ptyId} | cols=${term.cols} | rows=${term.rows}`);
      } catch { /* ignore */ }
      return false;
    }
    // macOS 只在 Ctrl 单独按下时（无 Shift/Meta/Alt）才有系统绑定干扰
    if (e.ctrlKey && !e.shiftKey && !e.metaKey && !e.altKey) {
      const data = MACOS_CTRL_MAP[e.code];
      if (data) {
        e.preventDefault();
        void enqueuePtyWrite(ptyId, data);
        return false;
      }
    }
    return true;
  });

  // 右键菜单统一由 TerminalInstance.tsx 的 onContextMenu 处理，
  // 此处不再拦截，避免与外层自定义菜单冲突并干扰 TUI 鼠标交互。

  // 用户输入 → PTY
  const onDataDisp = term.onData((data) => {
    term.scrollToBottom();
    // xterm replies to TUI cursor, device and colour queries without a local keystroke.
    if (/^\x1b(?:\[\??\d+;\d+R|\[[?>][\d;]+c|\[0n|\](?:10|11|12);rgb:[\da-fA-F/]+(?:\x07|\x1b\\))$/.test(data)) {
      void queueWrite(ptyId, data);
      return;
    }
    void enqueuePtyWrite(ptyId, data);
  });

  // 终端 resize → 同步到 PTY
  const onResizeDisp = term.onResize(({ cols, rows }) => {
    tap?.resize(ptyId);
    invoke('resize_pty', { ptyId, cols, rows });
  });

  // PTY 输出 → 终端
  let cancelled = false;
  let unlisten: (() => void) | undefined;
  listen<PtyOutputPayload>('pty-output', (event) => {
    if (event.payload.ptyId === ptyId) {
      const entry = cache.get(ptyId);
      if (entry) {
        const byteLen = UTF8_ENCODER.encode(event.payload.data).length;
        entry.outputDiag.writes += 1;
        entry.outputDiag.bytes += byteLen;
        entry.outputDiag.maxChunk = Math.max(entry.outputDiag.maxChunk, byteLen);
        const now = performance.now();
        if (now - entry.outputDiag.lastLogAt >= 5000) {
          logTerminalPerf(
            'terminal_write_diag',
            [
              `pty_id=${ptyId}`,
              `renderer=${entry.renderer}`,
              `writes=${entry.outputDiag.writes}`,
              `bytes=${entry.outputDiag.bytes}`,
              `max_chunk=${entry.outputDiag.maxChunk}`,
              `cols=${term.cols}`,
              `rows=${term.rows}`,
            ].join(' | '),
          );
          entry.outputDiag.writes = 0;
          entry.outputDiag.bytes = 0;
          entry.outputDiag.maxChunk = 0;
          entry.outputDiag.lastLogAt = now;
        }

        // cols/rows 漂移兜底：ResizeObserver 偶尔会漏触发（最小化还原、DPI 切换、
        // Allotment 过渡期 fit 算错等），导致 term.cols 跟可视宽度对不上，
        // 输出按错误 cols 折行，表现为长行横向溢出，必须等用户拖窗口才恢复。
        // 这里在输出落地前节流检测一次，偏差超阈值就自动 refit。
        if (now - entry.lastDriftCheckAt > 500 && entry.wrapper.clientWidth > 0) {
          entry.lastDriftCheckAt = now;
          try {
            const proposed = fitAddon.proposeDimensions();
            if (proposed) {
              const colsDrift = Math.abs(proposed.cols - term.cols);
              const rowsDrift = Math.abs(proposed.rows - term.rows);
              if (colsDrift > 2 || rowsDrift > 1) {
                fitAddon.fit();
                term.refresh(0, Math.max(term.rows - 1, 0));
                invoke('resize_pty', { ptyId, cols: term.cols, rows: term.rows }).catch(() => {});
                logTerminalPerf(
                  'terminal_auto_refit',
                  `pty_id=${ptyId} | cols_drift=${colsDrift} | rows_drift=${rowsDrift} | new_cols=${term.cols} | new_rows=${term.rows}`,
                );
              }
            }
          } catch { /* wrapper 未挂载到 DOM */ }
        }
      }
      const data = event.payload.data;
      if (tap) term.write(data, () => tap?.output(ptyId, data));
      else term.write(data);
    }
  }).then((fn) => {
    if (cancelled) fn();
    else unlisten = fn;
  });

  const cleanup = () => {
    cancelled = true;
    unlisten?.();
    onDataDisp.dispose();
    onResizeDisp.dispose();
    remoteStatusDisp.dispose();
    term.dispose();
  };

  const entry: CachedEntry = {
    term,
    fitAddon,
    wrapper,
    cleanup,
    renderer,
    webglAddon,
    outputDiag: { writes: 0, bytes: 0, maxChunk: 0, lastLogAt: performance.now() },
    lastDriftCheckAt: performance.now(),
  };
  cache.set(ptyId, entry);
  return entry;
}

/** 获取已缓存的终端（不创建新的） */
export function getCachedTerminal(ptyId: number): CachedTerminal | undefined {
  return cache.get(ptyId);
}

/** 彻底销毁终端（面板关闭 / kill_pty 后调用） */
export function disposeTerminal(ptyId: number): void {
  const entry = cache.get(ptyId);
  if (!entry) return;
  tap?.exit(ptyId);
  entry.wrapper.remove();
  entry.cleanup();
  cache.delete(ptyId);
  aiPtyIds.delete(ptyId);
}

export function updateAllTerminalThemes(terminalFollowTheme: boolean): void {
  const theme = getTerminalTheme(terminalFollowTheme);
  for (const entry of cache.values()) {
    entry.term.options.theme = theme;
  }
}

/** 切换所有已开启终端的 WebGL 渲染模式 */
export function updateAllTerminalWebgl(disabled: boolean): void {
  for (const [ptyId, entry] of cache.entries()) {
    if (disabled) {
      if (entry.webglAddon) {
        entry.webglAddon.dispose();
        entry.webglAddon = undefined;
        entry.renderer = 'dom';
        entry.term.refresh(0, Math.max(entry.term.rows - 1, 0));
        logTerminalPerf('terminal_webgl_disabled', `pty_id=${ptyId} | renderer=dom`);
      }
      continue;
    }

    if (FORCE_DISABLE_WEBGL || entry.webglAddon) {
      continue;
    }

    const loaded = loadWebglRenderer(entry.term, ptyId);
    if (loaded) {
      entry.webglAddon = loaded;
      entry.renderer = 'webgl';
      entry.term.refresh(0, Math.max(entry.term.rows - 1, 0));
      logTerminalPerf('terminal_webgl_enabled', `pty_id=${ptyId} | renderer=webgl`);
    }
  }
}

/** 切换终端字体 preset / 自定义字体后，刷新所有已开启终端 */
export function updateAllTerminalFonts(preset?: string, custom?: string): void {
  const fontFamily = resolveFontFamily(preset, custom);
  for (const entry of cache.values()) {
    entry.term.options.fontFamily = fontFamily;
    // 字体变更后字符宽高重新测量，必须重新 fit 一次保证 row/col 正确
    try {
      entry.fitAddon.fit();
    } catch {
      // 某些情况下 wrapper 还未挂载到 DOM，忽略
    }
  }
}

export function writePtyInput(ptyId: number, data: string): Promise<void> {
  return enqueuePtyWrite(ptyId, data);
}

/**
 * 获取当前选中文本：优先取 xterm 选区，fallback 到页面 DOM 选区。
 * DOM 兜底只接受当前终端内的选区；TUI 自己绘制的高亮不属于 DOM 选区。
 */
export function getAnySelectedText(ptyId: number): string {
  const entry = cache.get(ptyId);
  const termSel = entry?.term.getSelection() ?? '';
  if (termSel) return termSel;
  const selection = window.getSelection();
  if (!entry || !selection?.anchorNode || !selection.focusNode ||
      !entry.wrapper.contains(selection.anchorNode) || !entry.wrapper.contains(selection.focusNode)) {
    return '';
  }
  return selection.toString();
}

/** 把指定文本写入系统剪贴板。供右键菜单在弹出时已拿到快照的场景使用。 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    await writeText(text);
    return true;
  } catch {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
}

/** 复制当前选中文本到系统剪贴板（供快捷键 Ctrl+Shift+C 调用）。 */
export async function copyTerminalSelection(ptyId: number): Promise<boolean> {
  return copyTextToClipboard(getAnySelectedText(ptyId));
}

export const _isMacOS = /Mac OS X|Macintosh/.test(navigator.userAgent);
export const _isWindows = /Windows/.test(navigator.userAgent);
export const _isLinux = /Linux/.test(navigator.userAgent) && !_isWindows && !_isMacOS;

interface ClipboardPathImage {
  savedPath: string;
  terminalPath: string;
}

/** pane 当前的"传输层"：终端里看到的文件系统在哪。 */
type PtyTransport = 'local' | 'wsl' | 'ssh';

/**
 * 探测 pane 当前的传输层（后端扫进程树，见 process_monitor::get_pty_transport）。
 *
 * 为什么不能看 Shell 配置：
 *   用户几乎都是开一个 pwsh pane 之后手敲 `ssh xxx` / `wsl` 进去的，
 *   配置里的 command 永远是 pwsh。旧的 isWslPty() 就栽在这里——
 *   它恒返回 false，导致图片路径粘贴那条路一次都没走到过。
 *
 * 探测失败一律按 local 处理：保持与改动前完全一致的行为，不制造新的失败模式。
 */
async function getPtyTransport(ptyId: number): Promise<PtyTransport> {
  try {
    const transport = await invoke<string>('get_pty_transport', { ptyId });
    return transport === 'ssh' || transport === 'wsl' ? transport : 'local';
  } catch {
    return 'local';
  }
}

/** 把剪贴板图片落盘成临时 PNG，返回路径；任何环节失败返回 null */
async function trySaveStandardClipboardImage(): Promise<string | null> {
  try {
    const image = await readImage();
    const [rgba, size] = await Promise.all([image.rgba(), image.size()]);
    const path: string = await invoke('save_clipboard_rgba_image', {
      rgba: Array.from(rgba),
      width: size.width,
      height: size.height,
    });
    return path;
  } catch {
    return null;
  }
}

/** 保存截图并返回终端可读取路径；优先走 WebView RGBA，再走平台原生剪贴板。 */
async function trySaveClipboardImageForPathPaste(): Promise<ClipboardPathImage | null> {
  try {
    const image = await readImage();
    const [rgba, size] = await Promise.all([image.rgba(), image.size()]);
    return await invoke<ClipboardPathImage>('save_clipboard_rgba_image_for_path_paste', {
      rgba: Array.from(rgba),
      width: size.width,
      height: size.height,
    });
  } catch (pluginError) {
    try {
      return await invoke<ClipboardPathImage>('read_clipboard_image_for_path_paste');
    } catch (nativeError) {
      debugTerm('clipboard:path_image_save_failed', {
        pluginError: String(pluginError),
        nativeError: String(nativeError),
      });
      return null;
    }
  }
}

/**
 * 把本地图片推到 pane 所连的远端，返回远端绝对路径。
 *
 * 用于连云服务器的场景：远端没有宿主机的任何挂载，贴本地路径读不到，
 * 必须另开一条 ssh 连接把文件真的传过去（见 ssh_upload.rs）。
 *
 * 失败原因原样带回：免密没配 / /tmp 不可写 / 超时，对用户都是可行动的信息。
 */
async function uploadImageOverSsh(
  ptyId: number,
  localPath: string,
): Promise<{ remotePath: string } | { error: string }> {
  try {
    const remotePath = await invoke<string>('upload_image_over_ssh', { ptyId, localPath });
    return { remotePath };
  } catch (err) {
    debugTerm('clipboard:ssh_upload_failed', { localPath, error: String(err) });
    return { error: String(err) };
  }
}

/**
 * 探测 pane 所连沙箱是否提供 Code Sandbox xclip bridge（只探测、不上传）。
 * bridge helper 会当场从宿主机剪贴板拉图，成功后发图片快捷键即可生成原生图片块。
 */
async function probeSshClipboardBridge(
  ptyId: number,
  bridges: SshImageBridgeConfig[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await invoke('probe_ssh_clipboard_bridge', { ptyId, bridges });
    return { ok: true };
  } catch (err) {
    debugTerm('clipboard:ssh_bridge_probe_failed', { error: String(err) });
    return { ok: false, error: String(err) };
  }
}

/**
 * 把图片写进宿主机与沙箱共享的目录（例如映射成 /workspace/h-workspace 的目录），
 * 返回沙箱内路径；规则未配置共享目录或宿主机目录不存在时失败，调用方回退到 ssh 上传。
 */
async function stageImageInSshSharedDirectory(
  ptyId: number,
  localPath: string,
  bridges: SshImageBridgeConfig[],
): Promise<{ remotePath: string } | { error: string }> {
  try {
    const remotePath = await invoke<string>('stage_image_in_ssh_shared_directory', { ptyId, localPath, bridges });
    return { remotePath };
  } catch (err) {
    debugTerm('clipboard:ssh_shared_stage_failed', { localPath, error: String(err) });
    return { error: String(err) };
  }
}

/** 把 Explorer/Finder 复制的图片文件拷进共享目录，返回终端可读取路径。 */
async function tryCopyImageFileForPathPaste(path: string): Promise<ClipboardPathImage | null> {
  try {
    return await invoke<ClipboardPathImage>('copy_image_file_for_path_paste', { path });
  } catch (err) {
    debugTerm('clipboard:path_image_copy_failed', { path, error: String(err) });
    return null;
  }
}

/**
 * 返回 ptyId 对应 pane 的 AI provider。
 *
 * 优先使用当前 pane 的实时 AI 状态；若 monitor / hook 短暂抖回 idle，
 * 则在短时间内回退到最近一次已确认的 provider，避免图片/截图粘贴能力瞬间失效。
 */
function getAiProviderForPty(ptyId: number): AiProvider | null {
  const { projectStates } = useAppStore.getState();
  for (const ps of projectStates.values()) {
    for (const tab of ps.tabs) {
      const pane = findPaneByPty(tab.splitLayout, ptyId);
      if (pane) {
        const isAi =
          pane.status === 'ai-generating' ||
          pane.status === 'ai-thinking' ||
          pane.status === 'ai-complete' ||
          pane.status === 'ai-awaiting-input';
        if (isAi) {
          if (pane.aiProvider) {
            aiPtyProviders.set(ptyId, pane.aiProvider);
            return pane.aiProvider;
          }
          return aiPtyProviders.get(ptyId) ?? null;
        }
        return aiPtyIds.has(ptyId) ? (aiPtyProviders.get(ptyId) ?? null) : null;
      }
    }
  }
  return aiPtyIds.has(ptyId) ? (aiPtyProviders.get(ptyId) ?? null) : null;
}

// ── AI pane 剪贴板来源分类与粘贴路径 ──────────────────────────────────────────
//
// 剪贴板来源必须区分为以下几类，三种图片相关类型不可互换：
//
//   1. plain-text           → sendAiTextPaste
//   2. raw-image            → 路径提示或 sendAiScreenshotImagePaste（按平台/终端分流）
//   3. explorer-image-files → sendAiExplorerImageFilesPaste   （Explorer 复制的图片文件路径）
//   4. explorer-files       → sendAiExplorerFilesPaste        （Explorer 复制的普通文件路径）
//   5. finder-image-files   → sendAiExplorerImageFilesPaste   （Finder 复制的图片文件路径）
//   6. finder-files         → sendAiExplorerFilesPaste        （Finder 复制的普通文件路径）
//   7. rich-object          → Ctrl+V fallback                 （无法识别的富剪贴板对象）
//
// ─── 三种"图片相关"类型的本质区别 ─────────────────────────────────────────────
//
//   raw-image
//     = 截图工具/图片编辑器直接写入剪贴板的图片位图（CF_DIB/CF_BITMAP）。
//       Web Clipboard API 暴露 image/* MIME type。
//       SSH / WSL 与 macOS 非 Codex AI 终端走路径/桥接；本机 Codex 保留原生图片快捷键。
//
//   explorer-image-files / finder-image-files
//     = 资源管理器/Finder 复制的图片文件（CF_HDROP / public.file-url 文件路径列表）。
//       Rust 后端按扩展名判定（.png/.jpg/.gif 等）。
//       本质是文件路径引用，不是图片位图 → 不能走 Alt+V，否则报 "no image" 错误。
//       必须走专属路径 sendAiExplorerImageFilesPaste，与普通文件保持代码意图隔离。
//
//   explorer-files / finder-files
//     = 资源管理器/Finder 复制的普通文件（CF_HDROP，非图片扩展名）。
//       路径文本注入，Claude Code 自行处理文件引用。
//
//   rich-object
//     = Web API 可见的富对象但后端无法提取文件路径，Ctrl+V fallback。
//
// ─── 混用这些类型会导致 ────────────────────────────────────────────────────────
//   - Explorer 文件对象走 Alt+V → "no image" 错误
//   - 截图图片走文本路径 → 图片内容丢失
//   - explorer-image-files 与 explorer-files 共用同一函数 → 无法针对图片文件做独立优化

/**
 * AI pane 文本粘贴路径。
 *
 * term.paste() 内部包装 bracketed-paste 序列 \x1b[200~...\x1b[201~，
 * 让 Claude/Codex/Gemini CLI 识别为粘贴块（[Pasted text #1 +N lines]）。
 *
 * 为什么不用 enqueuePtyWrite 直接注入 bracketed-paste 字符串：
 *   直接注入绕过 xterm paste 管道，TUI CLI 不会识别为"粘贴事件"。
 *
 * 为什么要先 focus：
 *   右键等操作可能使焦点从 xterm 漂移，term.paste() 在失焦时静默失败。
 */
function sendAiTextPaste(ptyId: number, text: string): void {
  const entry = cache.get(ptyId);
  if (!entry) return;
  entry.term.focus();
  entry.term.paste(text);
}

/**
 * AI pane 截图图片粘贴路径（仅用于真正的图片位图剪贴板内容）。
 *
 * Windows      → Alt+V（\x1bv）：Claude/Codex 图片粘贴专用快捷键。
 * macOS+Claude/Antigravity → Ctrl+V（\x16）。
 * macOS+codex  → Alt+V（\x1bv）：Codex on mac 需要 Alt+V，与 Windows 一致。
 * Linux        → Ctrl+V（\x16）。
 *
 * 重要限制：
 *   - 仅在剪贴板内容确实是图片位图时使用（raw-image 分类）
 *   - 禁止对 Explorer/Finder 文件对象使用，否则报"no image"错误
 *   - 禁止对纯文本使用
 */
async function sendAiScreenshotImagePaste(ptyId: number, provider: AiProvider | null): Promise<void> {
  let key: string;
  let platform: string;
  if (_isWindows) {
    key = 'alt+v'; platform = 'windows';
    await enqueuePtyWrite(ptyId, '\x1bv');
  } else if (_isMacOS) {
    platform = 'mac';
    // Codex on mac 与 Windows 一致用 Alt+V；Claude/Antigravity 用 Ctrl+V
    if (provider === 'codex') {
      key = 'alt+v';
      await enqueuePtyWrite(ptyId, '\x1bv');
    } else {
      key = 'ctrl+v';
      await enqueuePtyWrite(ptyId, '\x16');
    }
  } else {
    key = 'ctrl+v'; platform = 'linux';
    await enqueuePtyWrite(ptyId, '\x16');
  }
  debugTerm('paste:image_shortcut', { ptyId, provider, key: key!, platform: platform! });
}

/**
 * AI pane 普通文件路径粘贴路径（explorer-files / finder-files）。
 *
 * 用于已经从 CF_HDROP / public.file-url 提取出路径的非图片文件情形。
 * 路径由 detectClipboardPayload 在分类时提前读取，此处只做格式化注入。
 *
 * 策略：
 *   - 路径含空格时加双引号，多个路径用空格分隔（与原生 PowerShell 粘贴行为一致）
 *   - 通过 sendAiTextPaste 触发 bracketed-paste，Claude Code 展示文件引用
 *
 * 为什么不用 sendAiScreenshotImagePaste（Alt+V）：
 *   CF_HDROP 是文件路径引用，不是图片位图（CF_DIB/CF_BITMAP）。
 *   Alt+V 要求剪贴板中有真实图片数据，文件引用会导致 "no image" 错误。
 *
 * 注意：图片文件路径请使用 sendAiExplorerImageFilesPaste，两者不可混用。
 */
function sendAiExplorerFilesPaste(ptyId: number, paths: string[]): void {
  // 含空格的路径加双引号，多个路径用空格分隔
  const text = paths.map((p) => (p.includes(' ') ? `"${p}"` : p)).join(' ');
  sendAiTextPaste(ptyId, text);
}

/**
 * AI pane 图片文件粘贴路径（explorer-image-files / finder-image-files）。
 *
 * 专用于从资源管理器/Finder 复制的图片文件（.png/.jpg/.gif 等扩展名）。
 * 与 sendAiExplorerFilesPaste（普通文件）严格分离，不可共用同一函数。
 *
 * ─── 策略：load_image_to_clipboard → Alt+V / Ctrl+V ─────────────────────────
 *   1. 调 Rust `load_image_to_clipboard(path)` 将图片文件内容写入系统剪贴板为位图
 *      Windows → CF_DIB；macOS → NSPasteboard TIFF
 *   2. 调 `sendAiScreenshotImagePaste`，与截图粘贴完全一致
 *      Windows/Codex → Alt+V；macOS+Claude → Ctrl+V
 *   AI CLI 从剪贴板读取真实图片位图，以图片块（[Pasted image #N]）展示。
 *
 * ─── 为什么不直接走 Alt+V（不经过此步骤）───────────────────────────────────────
 *   资源管理器复制的文件放的是 CF_HDROP（路径引用），不是 CF_DIB（位图）。
 *   直接 Alt+V 会让 AI CLI 读到 CF_HDROP，报 "no image" 错误。
 *   此函数先把文件内容解码为位图写入剪贴板，再触发 Alt+V，规避该问题。
 *
 * ─── 多图片处理 ──────────────────────────────────────────────────────────────
 *   多张图片依次加载→触发，AI CLI 按顺序产生多个图片块。
 *   若某张图片加载失败，降级为路径文本注入（不中断其余图片）。
 */
async function sendAiExplorerImageFilesPaste(
  ptyId: number,
  paths: string[],
  provider: AiProvider | null,
): Promise<void> {
  for (const path of paths) {
    try {
      // 将图片文件写入剪贴板位图（CF_DIB / NSPasteboard TIFF）
      await invoke('load_image_to_clipboard', { path });
      // 触发 AI CLI 图片粘贴快捷键（与截图路径完全一致）
      await sendAiScreenshotImagePaste(ptyId, provider);
    } catch {
      // 降级：路径文本注入（至少让 AI CLI 能按路径加载图片）
      sendAiTextPaste(ptyId, path.includes(' ') ? `"${path}"` : path);
    }
  }
}

// ── 剪贴板内容分类器 ────────────────────────────────────────────────────────────

type ClipboardPayloadKind =
  | 'plain-text'
  | 'raw-image'
  | 'explorer-image-files'  // Explorer 复制的图片文件（CF_HDROP，扩展名为图片）
  | 'explorer-files'        // Explorer 复制的普通文件（CF_HDROP，扩展名非图片）
  | 'finder-image-files'    // macOS Finder 复制的图片文件（public.file-url，扩展名为图片）
  | 'finder-files'          // macOS Finder 复制的普通文件（public.file-url）
  | 'rich-object'           // Web API 可见但无法提取文件路径的富对象（residual fallback）
  | 'empty-or-unknown';

interface ClipboardPayload {
  kind: ClipboardPayloadKind;
  text?: string;
  paths?: string[];  // explorer-image-files / explorer-files 时携带的文件路径列表
}

/** 图片文件扩展名集合，用于区分 explorer-image-files 和 explorer-files */
const IMAGE_FILE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp',
  '.bmp', '.svg', '.ico', '.tif', '.tiff',
]);

function isImageFilePath(p: string): boolean {
  const lower = p.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return false;
  return IMAGE_FILE_EXTENSIONS.has(lower.slice(dot));
}

/**
 * mac 上视为"文本类"的 MIME / UTI 类型集合。
 * 包含这些类型的 ClipboardItem 应优先走 plain-text 路径，
 * 而非误判为 rich-object（mac 应用复制文本时常附带 RTF/public.* 等额外类型）。
 */
const MAC_TEXT_LIKE_TYPES = new Set([
  'text/plain',
  'text/html',
  'text/rtf',
  'public.utf8-plain-text',
  'public.html',
  'public.rtf',
]);

function isMacTextLikeClipboardItem(item: ClipboardItem): boolean {
  return item.types.every((t) => MAC_TEXT_LIKE_TYPES.has(t));
}

/**
 * 检测剪贴板内容类型。
 *
 * 分类流程（v8）：
 *
 *   Step 1 — Web Clipboard API：
 *     - image/*          → raw-image，立即返回
 *
 *   Step 2 — Windows CF_HDROP 探测：
 *     - Rust read_clipboard_file_paths() 提取文件路径列表
 *     - 全部为图片扩展名 → explorer-image-files；否则 → explorer-files
 *
 *   Step 2b — macOS Finder 文件 URL 探测：
 *     - Rust read_clipboard_file_paths_macos() 读取 public.file-url
 *     - 全部为图片扩展名 → finder-image-files；否则 → finder-files
 *
 *   Step 3 — Web API 文本 / 富对象处理：
 *     - macOS：全是 text-like 类型 → plain-text；否则 → rich-object
 *     - Windows/Linux：有非 text/plain & text/html 类型 → rich-object；否则 → plain-text
 *
 *   Step 4 — Tauri fallback（Web API 完全不可用时）：
 *     - preferImage=true  → readImage() 先，readText() 后
 *     - preferImage=false → readText() 先，readImage() 后
 *
 * 设计原则：
 *   - raw-image（截图位图）与 finder/explorer-image-files（文件路径）严格分离
 *   - macOS 文本不因附带 RTF/public.* 而误判为 rich-object
 *   - Windows 现有分支顺序和 kind 名称不变
 */
async function detectClipboardPayload(preferImage = false): Promise<ClipboardPayload> {
  // Step 1: Web Clipboard API — 仅用于快速识别截图图片位图（image/*）
  // WebView2 对 Explorer 文件对象可能返回空 items 或 text/plain（仅文件名），
  // 因此不能仅靠 Web API 来判断是否有 CF_HDROP，必须在 Step 2 独立探测。
  let webItems: ClipboardItem[] = [];
  try {
    webItems = await navigator.clipboard.read();
    debugTerm('clipboard:web_items', {
      itemCount: webItems.length,
      itemTypes: webItems.map((i) => [...i.types]),
      preferImage,
    });
    for (const item of webItems) {
      // 截图工具（微信截图、系统截图等）写入 image/* MIME type → raw-image，立即返回
      // 截图位图优先级最高，不需要再检查 CF_HDROP
      if (item.types.some((t) => t.startsWith('image/'))) {
        debugTerm('clipboard:classified', { kind: 'raw-image', source: 'web-api-image' });
        return { kind: 'raw-image' };
      }
    }
  } catch (err) {
    debugTerm('clipboard:navigator_read_failed', { error: String(err) });
  }

  // Step 2: Windows CF_HDROP 探测（在 Web API 文本处理之前）
  //
  // 为什么放在 Web API text/plain 处理之前：
  //   WebView2 复制 Explorer 文件时，navigator.clipboard.read() 可能返回：
  //     a) 空 items 数组（CF_HDROP 不暴露为 Web 格式）
  //     b) text/plain（仅文件名，无完整路径）
  //   两种情况都无法正确识别 Explorer 文件对象，必须直接读 Win32 CF_HDROP。
  //   CF_HDROP invoke 在没有文件对象时极快（IsClipboardFormatAvailable 立即返回），
  //   不会对纯文本粘贴造成明显延迟。
  if (_isWindows) {
    try {
      const paths = await invoke<string[]>('read_clipboard_file_paths');
      if (paths && paths.length > 0) {
        // 全部是图片扩展名 → explorer-image-files；否则 → explorer-files
        const allImages = paths.every(isImageFilePath);
        return allImages
          ? { kind: 'explorer-image-files', paths }
          : { kind: 'explorer-files', paths };
      }
    } catch { /* 没有 CF_HDROP（非文件对象），继续 */ }
  }

  // Step 2b: macOS Finder 文件 URL 探测（Windows CF_HDROP 对等）
  // WKWebView 通常不暴露 public.file-url，必须通过 Rust 后端原生读取
  if (_isMacOS) {
    try {
      const paths = await invoke<string[]>('read_clipboard_file_paths_macos');
      if (paths && paths.length > 0) {
        const allImages = paths.every(isImageFilePath);
        return allImages
          ? { kind: 'finder-image-files', paths }
          : { kind: 'finder-files', paths };
      }
    } catch { /* 没有 file URL（非文件对象），继续 */ }
  }

  // Step 3: 处理 Web API 的文本 / 富对象结果（Explorer/Finder 文件已在 Step 2 处理完）
  for (const item of webItems) {
    if (_isMacOS) {
      // mac：text-like 类型（含 RTF / public.utf8-plain-text 等）优先走纯文本
      // 避免"复制文本时附带 RTF 类型"被误判为 rich-object
      if (isMacTextLikeClipboardItem(item)) {
        if (item.types.includes('text/plain')) {
          try {
            const blob = await item.getType('text/plain');
            const text = await blob.text();
            if (text.trim()) return { kind: 'plain-text', text };
          } catch { /* ignore */ }
        }
        continue; // text-like 但无有效 text/plain 内容，继续下一个 item
      }
      // 非 text-like → 先用 Tauri readImage() 二次探测 NSPasteboard。
      // macOS WKWebView 可能不暴露 image/* MIME，但 NSPasteboard 中
      // 实际有截图位图（如微信截图）。不检测的话会被误分为 rich-object，
      // 导致发 Ctrl+V 而非 Alt+V，Codex 图片粘贴失败。
      if (preferImage) {
        try {
          const image = await readImage();
          await image.size();
          debugTerm('clipboard:classified', { kind: 'raw-image', source: 'mac-tauri-readImage-fallback' });
          return { kind: 'raw-image' };
        } catch (err) {
          debugTerm('clipboard:readImage_failed', { error: String(err), context: 'mac-rich-object-fallback' });
        }
      }
      debugTerm('clipboard:classified', { kind: 'rich-object', source: 'mac-non-text-like' });
      return { kind: 'rich-object' };
    }

    // Windows / Linux：保持现有逻辑不动
    // 富对象（非 text/plain, 非 text/html）→ rich-object residual fallback
    const hasRich = item.types.some((t) => t !== 'text/plain' && t !== 'text/html');
    if (hasRich) {
      return { kind: 'rich-object' };
    }

    // 纯文本 → plain-text，立即返回，不探图（避免 1-2s 延迟）
    if (item.types.includes('text/plain')) {
      try {
        const blob = await item.getType('text/plain');
        const text = await blob.text();
        if (text.trim()) return { kind: 'plain-text', text };
      } catch { /* ignore */ }
    }
  }

  // Step 4: Tauri fallback（Web API 完全不可用 且 CF_HDROP 无结果时）
  if (preferImage) {
    // AI pane fallback：先尝试图片（截图位图），再尝试文本
    try {
      const image = await readImage();
      await image.size();
      return { kind: 'raw-image' };
    } catch { /* 非图片 */ }
    try {
      const text = await readText();
      if (text && text.trim()) return { kind: 'plain-text', text };
    } catch { /* ignore */ }
  } else {
    // 非 AI pane fallback：先尝试文本，再尝试图片
    // 防止 OS 缓存旧图片（如微信截图后又复制了文字）被 readImage() 误判
    try {
      const text = await readText();
      if (text && text.trim()) return { kind: 'plain-text', text };
    } catch { /* ignore */ }
    try {
      const image = await readImage();
      await image.size();
      return { kind: 'raw-image' };
    } catch { /* 非图片 */ }
  }

  return { kind: 'empty-or-unknown' };
}

/** 读取系统剪贴板并写入终端 PTY。
 *
 * AI pane（Claude / Codex / Gemini CLI）六条独立路径：
 *   plain-text             → sendAiTextPaste                — bracketed-paste，无延迟
 *   raw-image              → 路径提示或 sendAiScreenshotImagePaste — 按平台/终端分流
 *   explorer-image-files   → sendAiExplorerImageFilesPaste  — 文件→位图写入剪贴板→Alt+V
 *   finder-image-files     → sendAiExplorerImageFilesPaste  — 同上（macOS）
 *   explorer-files         → sendAiExplorerFilesPaste       — Explorer 普通文件路径注入
 *   finder-files           → sendAiExplorerFilesPaste       — Finder 普通文件路径注入
 *   rich-object            → Ctrl+V                        — 无法识别的富对象，residual fallback
 *
 *   三种"图片相关"类型严格区分（参见顶部注释）：
 *     raw-image              = 截图工具图片位图 → 路径提示或原生图片快捷键
 *     explorer-image-files   = Rust 加载文件→写 CF_DIB/TIFF→Alt+V，AI CLI 读取为图片块
 *     explorer-files         = 文件路径引用（非图片扩展名）→ 路径文本注入，文件引用
 *
 * 非 AI pane：
 *   plain-text  → 直接写文本
 *   raw-image   → readImage() 落盘 temp PNG → 平台原生兜底
 *   其余        → 尝试文本兜底
 */
export async function pasteToTerminal(ptyId: number): Promise<void> {
  const provider = getAiProviderForPty(ptyId);
  const isAiPane = !!provider;
  const transport = await getPtyTransport(ptyId);
  // ssh / wsl 下终端看到的不是宿主机文件系统：
  //   - 通用 SSH 对端无法读取宿主机剪贴板或路径
  //   - 宿主机的 C:\... / H:\... 路径对端也解析不了
  // 两者都改成"给出一个终端侧能打开的路径"，但拿到路径的方式不同：
  //   wsl → 落到宿主机与发行版共享的目录，换算成 WSL 路径
  //   ssh → 写进宿主机与沙箱的共享目录；没有共享目录时另开一条 ssh 连接传到远端 /tmp
  //
  // Code Sandbox 是例外：它提供 xclip bridge，可让 Claude Code 的图片快捷键产生
  // 原生图片块。bridge 不存在时回退到上面的路径文本。
  // 本机 Claude/Codex/Antigravity 直接读取宿主机剪贴板，使用原生图片附件入口。
  // Gemini 保留路径策略；SSH 沙箱保留 PNG 规范化、xclip bridge 和远端路径回退。
  const supportsMacImagePaste = provider === 'codex' || provider === 'claude' || provider === 'antigravity';
  const usesImagePathPaste = transport !== 'local' || (_isMacOS && isAiPane && !supportsMacImagePaste);

  // 诊断：AI pane 身份判定（文档 §5.2）
  if (TERM_DEBUG) {
    const { projectStates } = useAppStore.getState();
    let paneStatus: string | undefined;
    let aiProvider: string | undefined;
    for (const ps of projectStates.values()) {
      for (const tab of ps.tabs) {
        const pane = findPaneByPty(tab.splitLayout, ptyId);
        if (pane) { paneStatus = pane.status; aiProvider = pane.aiProvider; break; }
      }
      if (paneStatus) break;
    }
    debugTerm('paste:ai_identity', {
      ptyId, paneStatus, aiProvider, provider, isAiPane, transport, usesImagePathPaste,
    });
  }

  const clipboard = await detectClipboardPayload(isAiPane);

  if (usesImagePathPaste) {
    // 截图位图和"资源管理器复制的图片文件"走同一条路，区别只在于图片是从
    // 剪贴板解码出来的、还是本来就已经是磁盘上的文件。
    const imageFilePaths =
      clipboard.kind === 'explorer-image-files' || clipboard.kind === 'finder-image-files'
        ? clipboard.paths ?? []
        : [];

    if (clipboard.kind === 'raw-image' || imageFilePaths.length > 0) {
      let terminalPaths: string[];
      let failure = '无法读取剪贴板图片，未向终端粘贴内容';

      if (transport === 'ssh') {
        const bridges = selectedSshImageBridges(useAppStore.getState().config);

        // 1. 单张图片优先走 Code Sandbox xclip bridge：只探测不上传，bridge helper
        //    会当场从宿主机剪贴板取图，发图片快捷键后 Claude Code 显示原生 [Image #N]。
        //    Finder/Explorer 复制的是文件引用，先把文件内容写成剪贴板位图。
        //    macOS 上截图位图也要重写一遍：微信等应用只放 file-url + TIFF，
        //    桥接只认 PNG，必须先落盘再以 PNG 写回剪贴板。
        const imageCount = clipboard.kind === 'raw-image' ? 1 : imageFilePaths.length;
        if (imageCount === 1) {
          const bridge = await probeSshClipboardBridge(ptyId, bridges);
          let clipboardReady = bridge.ok;
          if (bridge.ok && (clipboard.kind !== 'raw-image' || _isMacOS)) {
            try {
              const sourcePath = clipboard.kind === 'raw-image'
                ? (await trySaveClipboardImageForPathPaste())?.savedPath
                : imageFilePaths[0];
              if (!sourcePath) throw new Error('无法读取剪贴板图片');
              await invoke('load_image_to_clipboard', { path: sourcePath });
            } catch (err) {
              debugTerm('clipboard:ssh_bridge_load_image_failed', { error: String(err) });
              clipboardReady = false;
            }
          }
          if (clipboardReady) {
            await sendAiScreenshotImagePaste(ptyId, provider);
            debugTerm('paste:route', {
              ptyId,
              provider,
              clipboardKind: clipboard.kind,
              route: 'ssh-clipboard-bridge-image',
            });
            return;
          }
          if (!bridge.ok) failure = bridge.error;
        }

        // 2. 路径文本回退。截图先落成本地文件；已经是文件的直接用。
        //    能写共享目录就不走 ssh；否则另开一条 ssh 连接把图片传到远端 /tmp。
        const localPaths = clipboard.kind === 'raw-image'
          ? [(await trySaveClipboardImageForPathPaste())?.savedPath]
          : imageFilePaths;
        const results = await Promise.all(
          localPaths
            .filter((p): p is string => !!p)
            .map(async (p) => {
              const staged = await stageImageInSshSharedDirectory(ptyId, p, bridges);
              return 'remotePath' in staged ? staged : uploadImageOverSsh(ptyId, p);
            }),
        );
        terminalPaths = results.flatMap((r) => ('remotePath' in r ? [r.remotePath] : []));
        // 远端失败的原因（免密没配、/tmp 不可写、超时）对用户有实际价值，
        // 别吞掉换成一句笼统的"读取失败"。
        const firstError = results.find((r) => 'error' in r);
        if (firstError && 'error' in firstError) failure = firstError.error;
      } else {
        const images = clipboard.kind === 'raw-image'
          ? [await trySaveClipboardImageForPathPaste()]
          : await Promise.all(imageFilePaths.map((p) => tryCopyImageFileForPathPaste(p)));
        terminalPaths = images
          .filter((image): image is ClipboardPathImage => image !== null)
          .map((image) => image.terminalPath);
      }

      if (terminalPaths.length === 0) {
        showErrorToast(failure);
        return;
      }
      const prompt = `请读取图片 ${terminalPaths.map((p) => `@${p}`).join(' ')}`;
      sendAiTextPaste(ptyId, prompt);
      debugTerm('paste:route', {
        ptyId,
        provider,
        clipboardKind: clipboard.kind,
        route: `${transport}-image-path`,
        terminalPaths,
      });
      return;
    }
  }

  if (isAiPane) {
    let route = 'noop';
    if (clipboard.kind === 'raw-image') {
      route = 'ai-raw-image';
      // 截图工具图片位图 → provider-aware 快捷键
      // Windows: Alt+V；macOS+codex: Alt+V；macOS+claude: Ctrl+V
      await sendAiScreenshotImagePaste(ptyId, provider);
    } else if (clipboard.kind === 'plain-text' && clipboard.text) {
      route = 'ai-text';
      // 纯文本 → xterm 原生 paste 管道，触发 bracketed-paste 块识别，无延迟
      sendAiTextPaste(ptyId, clipboard.text);
    } else if (
      (clipboard.kind === 'explorer-image-files' || clipboard.kind === 'finder-image-files') &&
      clipboard.paths
    ) {
      route = 'ai-image-files';
      // Explorer / Finder 图片文件：加载为剪贴板位图 → Alt+V，AI CLI 读取为图片块
      // load_image_to_clipboard 将文件写入 CF_DIB/TIFF，再触发与截图相同的粘贴路径
      await sendAiExplorerImageFilesPaste(ptyId, clipboard.paths, provider);
    } else if (
      (clipboard.kind === 'explorer-files' || clipboard.kind === 'finder-files') &&
      clipboard.paths
    ) {
      route = 'ai-files';
      // Explorer / Finder 普通文件路径：路径文本注入，Claude Code 展示文件引用
      // 注意：文件路径引用 ≠ 图片位图，不能走 Alt+V
      sendAiExplorerFilesPaste(ptyId, clipboard.paths);
    } else if (clipboard.kind === 'rich-object') {
      route = 'ai-rich-object-ctrl-v';
      // 无法识别的富对象 residual fallback：Ctrl+V 让 AI CLI 自行决策
      await enqueuePtyWrite(ptyId, '\x16');
    } else {
      // empty-or-unknown：若有附带文本则走文本路径，否则不操作
      if (clipboard.text) {
        route = 'ai-text-fallback';
        sendAiTextPaste(ptyId, clipboard.text);
      }
    }
    debugTerm('paste:route', { ptyId, provider, clipboardKind: clipboard.kind, route });
    return;
  }

  // 非 AI pane
  if (clipboard.kind === 'plain-text' && clipboard.text) {
    await enqueuePtyWrite(ptyId, clipboard.text);
    return;
  }

  if (clipboard.kind === 'raw-image') {
    const stdPath = await trySaveStandardClipboardImage();
    if (stdPath) {
      await enqueuePtyWrite(ptyId, stdPath);
      return;
    }
    if (_isMacOS) {
      try {
        const path: string = await invoke('read_clipboard_image_macos');
        await enqueuePtyWrite(ptyId, path);
        return;
      } catch { /* 继续 */ }
    }
    if (_isWindows) {
      try {
        const path: string = await invoke('read_clipboard_image');
        await enqueuePtyWrite(ptyId, path);
        return;
      } catch { /* 继续 */ }
    }
  }

  // rich-object / unknown / 图片落盘全失败：先尝试文本，最后 Alt+V 保险
  if (clipboard.text) {
    await enqueuePtyWrite(ptyId, clipboard.text);
    return;
  }
  await enqueuePtyWrite(ptyId, '\x1bv');
}
