import { useState, useEffect, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { useAppStore } from '../store';
import { checkForUpdate, compareVersions, type ReleaseInfo } from '../utils/updateChecker';
import { applyTheme } from '../utils/themeManager';
import { updateAllTerminalThemes, updateAllTerminalFonts, updateAllTerminalWebgl, FONT_PRESET_OPTIONS } from '../utils/terminalCache';
import type { HookConfigSnippet, CodexPermissionMode, ShellConfig, SshImageBridgeConfig } from '../types';
import { SshImageBridgeSelect } from './SshImageBridgeSelect';
import { updateSshImageBridges } from '../utils/sshImageBridges';

interface Props {
  open: boolean;
  onClose: () => void;
  initialPage?: SettingsPage;
}

type SettingsPage = 'terminal' | 'ssh-bridge' | 'system' | 'hook' | 'shortcuts' | 'diagnostics' | 'about';

// ─── ShellRow（终端设置子组件）───

function ShellRow({
  shell,
  isDefault,
  onSetDefault,
  onDelete,
  onUpdate,
}: {
  shell: ShellConfig;
  isDefault: boolean;
  onSetDefault: () => void;
  onDelete: () => void;
  onUpdate: (s: ShellConfig) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(shell.name);
  const [command, setCommand] = useState(shell.command);
  const [args, setArgs] = useState(shell.args?.join(' ') ?? '');

  useEffect(() => {
    setName(shell.name);
    setCommand(shell.command);
    setArgs(shell.args?.join(' ') ?? '');
  }, [shell]);

  const handleSave = () => {
    onUpdate({
      name: name.trim() || shell.name,
      command: command.trim() || shell.command,
      args: args.trim() ? args.trim().split(/\s+/) : undefined,
    });
    setEditing(false);
  };

  if (editing) {
    return (
      <div className="flex flex-col gap-2 p-3 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-default)]">
        <div className="flex gap-2">
          <input
            className="flex-1 bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base outline-none focus:border-[var(--accent)]"
            placeholder="名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            className="flex-[2] bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base outline-none focus:border-[var(--accent)] font-mono"
            placeholder="命令路径"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
          />
        </div>
        <div className="flex gap-2 items-center">
          <input
            className="flex-1 bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base outline-none focus:border-[var(--accent)] font-mono"
            placeholder="启动参数（空格分隔，可选）"
            value={args}
            onChange={(e) => setArgs(e.target.value)}
          />
          <button
            className="px-3 py-1 text-base bg-[var(--accent)] text-[var(--bg-base)] rounded-[var(--radius-sm)] hover:opacity-90 transition-opacity"
            onClick={handleSave}
          >
            保存
          </button>
          <button
            className="px-3 py-1 text-base text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
            onClick={() => setEditing(false)}
          >
            取消
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-3 px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] group hover:border-[var(--border-default)] transition-colors">
      <div
        className={`w-3 h-3 rounded-full border-2 cursor-pointer transition-colors flex-shrink-0 ${
          isDefault
            ? 'border-[var(--accent)] bg-[var(--accent)]'
            : 'border-[var(--border-strong)] hover:border-[var(--accent)]'
        }`}
        onClick={onSetDefault}
        title="设为默认"
      />
      <div className="flex-1 min-w-0">
        <div className="text-base font-medium text-[var(--text-primary)]">{shell.name}</div>
        <div className="text-sm text-[var(--text-muted)] font-mono truncate">
          {shell.command}{shell.args ? ` ${shell.args.join(' ')}` : ''}
        </div>
      </div>
      <div className="hidden group-hover:flex items-center gap-1">
        <button
          className="px-2 py-0.5 text-sm text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
          onClick={() => setEditing(true)}
        >
          编辑
        </button>
        <button
          className="px-2 py-0.5 text-sm text-[var(--text-muted)] hover:text-[var(--color-error)] transition-colors"
          onClick={onDelete}
        >
          删除
        </button>
      </div>
    </div>
  );
}

// ─── TerminalSettings（终端设置页）───

function TerminalSettings() {
  const config = useAppStore((s) => s.config);
  const setConfig = useAppStore((s) => s.setConfig);

  const [shells, setShells] = useState<ShellConfig[]>([]);
  const [defaultShell, setDefaultShell] = useState('');
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCommand, setNewCommand] = useState('');
  const [newArgs, setNewArgs] = useState('');

  useEffect(() => {
    setShells([...config.availableShells]);
    setDefaultShell(config.defaultShell);
    setAdding(false);
  }, [config]);

  const save = useCallback(async (updatedShells: ShellConfig[], updatedDefault: string) => {
    const newConfig = {
      ...useAppStore.getState().config,
      availableShells: updatedShells,
      defaultShell: updatedDefault,
    };
    setConfig(newConfig);
    await invoke('save_config', { config: newConfig });
  }, [setConfig]);

  const handleAdd = () => {
    if (!newName.trim() || !newCommand.trim()) return;
    const shell: ShellConfig = {
      name: newName.trim(),
      command: newCommand.trim(),
      args: newArgs.trim() ? newArgs.trim().split(/\s+/) : undefined,
    };
    const updated = [...shells, shell];
    setShells(updated);
    setAdding(false);
    setNewName('');
    setNewCommand('');
    setNewArgs('');
    const def = defaultShell || shell.name;
    setDefaultShell(def);
    save(updated, def);
  };

  const handleDelete = (idx: number) => {
    const updated = shells.filter((_, i) => i !== idx);
    setShells(updated);
    const def = updated.find((s) => s.name === defaultShell)
      ? defaultShell
      : updated[0]?.name ?? '';
    setDefaultShell(def);
    save(updated, def);
  };

  const handleUpdate = (idx: number, shell: ShellConfig) => {
    const wasDefault = shells[idx].name === defaultShell;
    const updated = shells.map((s, i) => (i === idx ? shell : s));
    setShells(updated);
    const def = wasDefault ? shell.name : defaultShell;
    setDefaultShell(def);
    save(updated, def);
  };

  const handleSetDefault = (name: string) => {
    setDefaultShell(name);
    save(shells, name);
  };

  return (
    <div className="space-y-2">
      <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">
        可用终端（●= 默认）
      </div>
      {shells.map((shell, idx) => (
        <ShellRow
          key={`${shell.name}-${idx}`}
          shell={shell}
          isDefault={shell.name === defaultShell}
          onSetDefault={() => handleSetDefault(shell.name)}
          onDelete={() => handleDelete(idx)}
          onUpdate={(s) => handleUpdate(idx, s)}
        />
      ))}

      {adding ? (
        <div className="flex flex-col gap-2 p-3 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--accent)] border-dashed">
          <div className="flex gap-2">
            <input
              className="flex-1 bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base outline-none focus:border-[var(--accent)]"
              placeholder="名称（如 pwsh）"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              autoFocus
            />
            <input
              className="flex-[2] bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base outline-none focus:border-[var(--accent)] font-mono"
              placeholder="命令路径（如 pwsh 或 C:\...\bash.exe）"
              value={newCommand}
              onChange={(e) => setNewCommand(e.target.value)}
            />
          </div>
          <div className="flex gap-2 items-center">
            <input
              className="flex-1 bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base outline-none focus:border-[var(--accent)] font-mono"
              placeholder="启动参数（空格分隔，可选）"
              value={newArgs}
              onChange={(e) => setNewArgs(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleAdd()}
            />
            <button
              className="px-3 py-1 text-base bg-[var(--accent)] text-[var(--bg-base)] rounded-[var(--radius-sm)] hover:opacity-90 transition-opacity"
              onClick={handleAdd}
            >
              添加
            </button>
            <button
              className="px-3 py-1 text-base text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
              onClick={() => setAdding(false)}
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        <button
          className="w-full py-2.5 border border-dashed border-[var(--border-default)] rounded-[var(--radius-md)] text-base text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--accent)] transition-all"
          onClick={() => setAdding(true)}
        >
          + 添加终端
        </button>
      )}

      <div className="pt-3 text-sm text-[var(--text-muted)]">
        点击圆点设为默认终端 · 新建终端标签页时可选择类型
      </div>
    </div>
  );
}

// ─── SshImageBridgeSettings（SSH 图片桥接设置）───

function newSshImageBridge(): SshImageBridgeConfig {
  const id = globalThis.crypto?.randomUUID?.() ?? `ssh-bridge-${Date.now()}`;
  return {
    id,
    name: '新的沙箱桥接',
    sshHost: '',
    remoteDirectory: '/workspace/clipboard',
    probeCommand: 'test -x {directory}/bin/xclip',
    filePrefix: 'clipboard-',
    hostSharedDirectory: '',
    remoteSharedDirectory: '/workspace/h-workspace',
    sharedImageSubdirectory: 'temp',
  };
}

function SshImageBridgeRow({
  bridge,
  onUpdate,
  onDelete,
  onDuplicate,
  onSelect,
  active,
}: {
  bridge: SshImageBridgeConfig;
  onUpdate: (bridge: SshImageBridgeConfig) => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onSelect: () => void;
  active: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(bridge);

  useEffect(() => setDraft(bridge), [bridge]);

  const setField = (field: keyof SshImageBridgeConfig, value: string) => {
    setDraft((current) => ({ ...current, [field]: value }));
  };

  const save = () => {
    const normalized = {
      ...draft,
      name: draft.name.trim() || '未命名桥接',
      sshHost: draft.sshHost.trim(),
      remoteDirectory: draft.remoteDirectory.trim(),
      probeCommand: draft.probeCommand.trim(),
      hostSharedDirectory: (draft.hostSharedDirectory ?? '').trim(),
      remoteSharedDirectory: (draft.remoteSharedDirectory ?? '').trim(),
      sharedImageSubdirectory: (draft.sharedImageSubdirectory ?? '').trim(),
    };
    if (!normalized.sshHost || !normalized.remoteDirectory || !normalized.probeCommand) return;
    onUpdate(normalized);
    setEditing(false);
  };

  if (!editing) {
    return (
      <div className="flex items-center gap-3 px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] group hover:border-[var(--border-default)] transition-colors">
        <div className="flex-1 min-w-0">
          <div className="text-base font-medium text-[var(--text-primary)]">{bridge.name}{active && <span className="ml-2 text-sm text-[var(--accent)]">当前使用</span>}</div>
          <div className="text-sm text-[var(--text-muted)] font-mono truncate">ssh {bridge.sshHost || '(未配置)'}</div>
          <div className="text-sm text-[var(--text-muted)] font-mono truncate">
            共享目录 {bridge.hostSharedDirectory ? `${bridge.hostSharedDirectory} → ${bridge.remoteSharedDirectory}/${bridge.sharedImageSubdirectory}` : '(未配置，回退 ssh 上传)'}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <button className="px-2 py-0.5 text-sm text-[var(--accent)] disabled:opacity-50" onClick={onSelect} disabled={active}>使用</button>
          <button className="px-2 py-0.5 text-sm text-[var(--text-muted)] hover:text-[var(--text-primary)]" onClick={onDuplicate}>复制配置</button>
          <button className="px-2 py-0.5 text-sm text-[var(--text-muted)] hover:text-[var(--text-primary)]" onClick={() => setEditing(true)}>编辑</button>
          <button className="px-2 py-0.5 text-sm text-[var(--text-muted)] hover:text-[var(--color-error)]" onClick={onDelete}>删除</button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2 p-3 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--accent)] border-dashed">
      <input className="w-full bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base outline-none focus:border-[var(--accent)]" value={draft.name} placeholder="规则名称" onChange={(e) => setField('name', e.target.value)} />
      <input className="w-full bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base font-mono outline-none focus:border-[var(--accent)]" value={draft.sshHost} placeholder="SSH 目标，多个用逗号分隔，例如 4,claude" onChange={(e) => setField('sshHost', e.target.value)} />
      <input className="w-full bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base font-mono outline-none focus:border-[var(--accent)]" value={draft.remoteDirectory} placeholder="远端图片桥接目录" onChange={(e) => setField('remoteDirectory', e.target.value)} />
      <input className="w-full bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base font-mono outline-none focus:border-[var(--accent)]" value={draft.probeCommand} placeholder="就绪探测命令，支持 {directory}" onChange={(e) => setField('probeCommand', e.target.value)} />
      <div className="pt-1 text-sm text-[var(--text-muted)]">共享目录（可选）：配置后图片直接写进共享目录，不再经 ssh 上传</div>
      <input className="w-full bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base font-mono outline-none focus:border-[var(--accent)]" value={draft.hostSharedDirectory ?? ''} placeholder="宿主机共享目录，例如 H:\workspace 或 Mac 上映射到沙箱的目录" onChange={(e) => setField('hostSharedDirectory', e.target.value)} />
      <input className="w-full bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base font-mono outline-none focus:border-[var(--accent)]" value={draft.remoteSharedDirectory ?? ''} placeholder="沙箱内对应路径，例如 /workspace/h-workspace" onChange={(e) => setField('remoteSharedDirectory', e.target.value)} />
      <input className="w-full bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base font-mono outline-none focus:border-[var(--accent)]" value={draft.sharedImageSubdirectory ?? ''} placeholder="图片子目录，例如 temp" onChange={(e) => setField('sharedImageSubdirectory', e.target.value)} />
      <div className="flex gap-2 justify-end">
        <button className="px-3 py-1 text-base bg-[var(--accent)] text-[var(--bg-base)] rounded-[var(--radius-sm)] hover:opacity-90" onClick={save}>保存</button>
        <button className="px-3 py-1 text-base text-[var(--text-muted)] hover:text-[var(--text-primary)]" onClick={() => { setDraft(bridge); setEditing(false); }}>取消</button>
      </div>
    </div>
  );
}

export function SshImageBridgeSettings() {
  const config = useAppStore((s) => s.config);
  const bridges = config.sshImageBridges ?? [];

  const duplicate = (bridge: SshImageBridgeConfig) => {
    let name = `${bridge.name} 副本`;
    for (let index = 2; bridges.some((item) => item.name === name); index++) {
      name = `${bridge.name} 副本 ${index}`;
    }
    const copy = { ...bridge, id: newSshImageBridge().id, name };
    void updateSshImageBridges([...bridges, copy]);
  };

  return (
    <div className="space-y-4">
      <div>
        <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">SSH 图片桥接</div>
        <p className="text-sm text-[var(--text-muted)] leading-5">匹配的 SSH 终端粘贴单张图片时，先执行就绪探测（不上传），成功则发送图片快捷键，由沙箱的 xclip 桥接直接读取宿主机剪贴板，生成原生 [Image #N]。探测失败时，若配置了共享目录且宿主机目录存在，就把图片写入共享目录并粘贴沙箱内路径；否则回退到 ssh 上传到远端 /tmp。</p>
      </div>
      <SshImageBridgeSelect />
      <p className="text-sm text-[var(--text-muted)] leading-5">切换后从下一次图片粘贴生效，也可在主窗口顶部快速切换。选择具体配置时只使用该配置，SSH 目标仍需匹配；自动模式按目标匹配已有配置。</p>
      <div className="space-y-2">
        {bridges.map((bridge) => (
          <SshImageBridgeRow
            key={bridge.id}
            bridge={bridge}
            active={config.activeSshImageBridgeId === bridge.id}
            onSelect={() => void updateSshImageBridges(bridges, bridge.id)}
            onDuplicate={() => duplicate(bridge)}
            onUpdate={(next) => void updateSshImageBridges(bridges.map((item) => item.id === next.id ? next : item))}
            onDelete={() => void updateSshImageBridges(bridges.filter((item) => item.id !== bridge.id))}
          />
        ))}
      </div>
      <button className="w-full py-2.5 border border-dashed border-[var(--border-default)] rounded-[var(--radius-md)] text-base text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--accent)] transition-all" onClick={() => void updateSshImageBridges([...bridges, newSshImageBridge()])}>+ 添加桥接配置</button>
      <div className="text-sm text-[var(--text-muted)] leading-5">“就绪探测命令”会在匹配的远端 SSH 主机执行，必须只在图片桥接可用时返回成功。<code>{'{directory}'}</code> 会替换成上面的远端目录。</div>
    </div>
  );
}

// ─── FontSizeSlider ───

function FontSizeSlider({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-base text-[var(--text-primary)]">{label}</span>
        <span className="text-base font-mono text-[var(--accent)]">{value}px</span>
      </div>
      <div className="flex items-center gap-3">
        <span className="text-sm text-[var(--text-muted)]">{min}</span>
        <input
          type="range"
          min={min}
          max={max}
          step={1}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className="flex-1 accent-[var(--accent)] h-1.5 cursor-pointer"
        />
        <span className="text-sm text-[var(--text-muted)]">{max}</span>
      </div>
    </div>
  );
}

// ─── SystemSettings（系统设置页）───

const IS_MACOS = /Mac OS X|Macintosh/.test(navigator.userAgent);

// macOS 隐私与安全 → 完全磁盘访问 子页面 URL Scheme。
// 旧版（Big Sur ~ Ventura）走 com.apple.preference.security?Privacy_AllFiles；
// 新版 System Settings（Ventura+）也兼容此 anchor，会直接定位到 FDA 列表。
const FDA_PREF_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';

function SystemSettings() {
  const config = useAppStore((s) => s.config);
  const setConfig = useAppStore((s) => s.setConfig);

  const [vscodePathDraft, setVscodePathDraft] = useState(config.vscodePath ?? '');

  // ── macOS Full Disk Access 状态 ────────────────────────────────────────
  // null = 加载中；true = 已授予（所有目录免授权）；false = 未授予（fallback 到逐项目 bookmark）
  const [fdaGranted, setFdaGranted] = useState<boolean | null>(null);
  const [fdaChecking, setFdaChecking] = useState(false);

  const refreshFda = useCallback(async (forceRecheck = false) => {
    if (!IS_MACOS) return;
    setFdaChecking(true);
    try {
      const cmd = forceRecheck ? 'recheck_full_disk_access' : 'get_full_disk_access_status';
      const ok = await invoke<boolean>(cmd);
      setFdaGranted(ok);
    } catch {
      setFdaGranted(false);
    } finally {
      setFdaChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!IS_MACOS) return;
    void refreshFda(false);
    // 用户去系统设置改完权限切回 Mini-Term 时窗口 focus，自动 recheck 一次。
    // 避免必须重启 app 才能让 ensure_path_access 短路生效。
    const onFocus = () => { void refreshFda(true); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshFda]);

  useEffect(() => {
    setVscodePathDraft(config.vscodePath ?? '');
  }, [config.vscodePath]);

  const persistVscodePath = useCallback(
    (value: string) => {
      const trimmed = value.trim();
      const current = useAppStore.getState().config.vscodePath ?? '';
      if (trimmed === current) return;
      const newConfig = {
        ...useAppStore.getState().config,
        vscodePath: trimmed ? trimmed : undefined,
      };
      setConfig(newConfig);
      invoke('save_config', { config: newConfig });
    },
    [setConfig],
  );

  const handleBrowseVscodePath = useCallback(async () => {
    const isWindows = navigator.userAgent.includes('Windows');
    const selected = await openDialog({
      title: '选择 VS Code 可执行文件',
      multiple: false,
      directory: false,
      filters: isWindows
        ? [{ name: 'VS Code', extensions: ['exe'] }]
        : undefined,
    });
    if (typeof selected === 'string' && selected.trim()) {
      setVscodePathDraft(selected);
      persistVscodePath(selected);
    }
  }, [persistVscodePath]);

  const handleUiFontSizeChange = useCallback((size: number) => {
    const newConfig = { ...useAppStore.getState().config, uiFontSize: size };
    setConfig(newConfig);
    document.documentElement.style.fontSize = `${size}px`;
    invoke('save_config', { config: newConfig });
  }, [setConfig]);

  const handleTerminalFontSizeChange = useCallback((size: number) => {
    const newConfig = { ...useAppStore.getState().config, terminalFontSize: size };
    setConfig(newConfig);
    invoke('save_config', { config: newConfig });
  }, [setConfig]);

  const handleThemeChange = useCallback((theme: 'auto' | 'light' | 'dark') => {
    const newConfig = { ...useAppStore.getState().config, theme };
    setConfig(newConfig);
    applyTheme(theme);
    updateAllTerminalThemes(newConfig.terminalFollowTheme ?? true);
    invoke('save_config', { config: newConfig });
  }, [setConfig]);

  const handleTerminalFollowThemeChange = useCallback((follow: boolean) => {
    const newConfig = { ...useAppStore.getState().config, terminalFollowTheme: follow };
    setConfig(newConfig);
    updateAllTerminalThemes(follow);
    invoke('save_config', { config: newConfig });
  }, [setConfig]);

  const handleAiCompletionPopupChange = useCallback((enabled: boolean) => {
    const newConfig = { ...useAppStore.getState().config, aiCompletionPopup: enabled };
    setConfig(newConfig);
    invoke('save_config', { config: newConfig });
  }, [setConfig]);

  const handleAiCompletionTaskbarFlashChange = useCallback((enabled: boolean) => {
    const newConfig = { ...useAppStore.getState().config, aiCompletionTaskbarFlash: enabled };
    setConfig(newConfig);
    invoke('save_config', { config: newConfig });
  }, [setConfig]);

  const handleCodexPermissionModeChange = useCallback((mode: CodexPermissionMode) => {
    const newConfig = { ...useAppStore.getState().config, codexPermissionMode: mode };
    setConfig(newConfig);
    invoke('save_config', { config: newConfig });
  }, [setConfig]);

  const handleTerminalFontPresetChange = useCallback((preset: string) => {
    const cur = useAppStore.getState().config;
    const newConfig = { ...cur, terminalFontPreset: preset };
    setConfig(newConfig);
    updateAllTerminalFonts(preset, newConfig.terminalCustomFontFamily);
    invoke('save_config', { config: newConfig });
  }, [setConfig]);

  const handleTerminalCustomFontChange = useCallback((value: string) => {
    const cur = useAppStore.getState().config;
    const newConfig = { ...cur, terminalCustomFontFamily: value };
    setConfig(newConfig);
    if ((cur.terminalFontPreset ?? 'system') === 'custom') {
      updateAllTerminalFonts('custom', value);
    }
    invoke('save_config', { config: newConfig });
  }, [setConfig]);

  return (
    <div className="space-y-6">
      {/* macOS 完全磁盘访问（仅 macOS 显示） */}
      {IS_MACOS && (
        <div className="px-3 py-3 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-default)] space-y-2">
          <div className="flex items-start justify-between gap-3">
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-base text-[var(--text-primary)]">macOS 完全磁盘访问</span>
                {/* 状态徽章：已授予绿色 / 未授予橙色 / 加载中灰色 */}
                {fdaGranted === null ? (
                  <span className="px-1.5 py-0.5 text-xs rounded bg-[var(--bg-elevated)] text-[var(--text-muted)]">
                    检测中…
                  </span>
                ) : fdaGranted ? (
                  <span className="px-1.5 py-0.5 text-xs rounded bg-emerald-500/15 text-emerald-500 border border-emerald-500/30">
                    已授予
                  </span>
                ) : (
                  <span className="px-1.5 py-0.5 text-xs rounded bg-amber-500/15 text-amber-500 border border-amber-500/30">
                    未授予
                  </span>
                )}
              </div>
              <div className="text-sm text-[var(--text-muted)] mt-1 leading-relaxed">
                {fdaGranted
                  ? '已开启完全磁盘访问。所有目录（Documents / Downloads / 桌面 / 外部卷等）均无需再逐个授权。'
                  : '把 Mini-Term 加入「完全磁盘访问」列表后，访问受保护目录时不再逐个弹窗授权。'}
              </div>
            </div>
            <div className="flex flex-col gap-2 flex-shrink-0">
              {!fdaGranted && (
                <button
                  type="button"
                  className="px-3 py-1.5 text-base bg-[var(--accent)] text-[var(--bg-base)] rounded-[var(--radius-sm)] hover:opacity-90 transition-opacity whitespace-nowrap"
                  onClick={() => openUrl(FDA_PREF_URL)}
                >
                  打开系统设置
                </button>
              )}
              <button
                type="button"
                disabled={fdaChecking}
                className="px-3 py-1.5 text-sm bg-[var(--bg-elevated)] text-[var(--text-secondary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] hover:border-[var(--accent)] transition-colors whitespace-nowrap disabled:opacity-50"
                onClick={() => refreshFda(true)}
              >
                {fdaChecking ? '检测中…' : '重新检测'}
              </button>
            </div>
          </div>
          {!fdaGranted && (
            <div className="text-xs text-[var(--text-muted)] leading-relaxed pt-1 border-t border-[var(--border-subtle)]">
              操作步骤：① 点击「打开系统设置」 → ② 在「完全磁盘访问权限」列表点 ＋ → ③ 选 Mini-Term 并打开开关 → ④ 切回本应用，状态会自动刷新（无需重启）。
            </div>
          )}
        </div>
      )}

      {/* 主题模式 */}
      <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">
        主题
      </div>

      <div className="flex gap-2 mb-4">
        {([
          { value: 'dark' as const, label: '深色' },
          { value: 'light' as const, label: '浅色' },
          { value: 'auto' as const, label: '跟随系统' },
        ]).map((opt) => (
          <button
            key={opt.value}
            className={`flex-1 py-2 rounded-[var(--radius-sm)] text-base transition-all ${
              config.theme === opt.value
                ? 'bg-[var(--accent-muted)] text-[var(--accent)] border border-[var(--accent)]'
                : 'bg-[var(--bg-base)] text-[var(--text-secondary)] border border-[var(--border-default)] hover:border-[var(--accent)]'
            }`}
            onClick={() => handleThemeChange(opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* 终端跟随主题 */}
      <div className="flex items-center justify-between px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] mb-6">
        <div>
          <div className="text-base text-[var(--text-primary)]">终端跟随主题</div>
          <div className="text-sm text-[var(--text-muted)]">关闭时终端始终使用深色方案</div>
        </div>
        <button
          className={`relative w-9 h-5 rounded-full transition-colors ${
            config.terminalFollowTheme ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]'
          }`}
          onClick={() => handleTerminalFollowThemeChange(!config.terminalFollowTheme)}
        >
          <span
            className={`absolute top-0.5 left-0 w-4 h-4 rounded-full bg-white transition-transform ${
              config.terminalFollowTheme ? 'translate-x-[18px]' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>

      {/* AI 完成弹框提醒 */}
      <div className="flex items-center justify-between px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] mb-3">
        <div>
          <div className="text-base text-[var(--text-primary)]">AI 完成弹框提醒</div>
          <div className="text-sm text-[var(--text-muted)]">AI 任务结束时在右下角弹出提醒卡片</div>
        </div>
        <button
          className={`relative w-9 h-5 rounded-full transition-colors ${
            config.aiCompletionPopup ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]'
          }`}
          onClick={() => handleAiCompletionPopupChange(!config.aiCompletionPopup)}
        >
          <span
            className={`absolute top-0.5 left-0 w-4 h-4 rounded-full bg-white transition-transform ${
              config.aiCompletionPopup ? 'translate-x-[18px]' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>

      {/* AI 完成任务栏闪烁 */}
      <div className="flex items-center justify-between px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] mb-6">
        <div>
          <div className="text-base text-[var(--text-primary)]">AI 完成任务栏闪烁</div>
          <div className="text-sm text-[var(--text-muted)]">AI 任务结束且窗口失焦时请求用户注意（Windows 闪烁任务栏，macOS 跳动 Dock）</div>
        </div>
        <button
          className={`relative w-9 h-5 rounded-full transition-colors ${
            config.aiCompletionTaskbarFlash ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]'
          }`}
          onClick={() => handleAiCompletionTaskbarFlashChange(!config.aiCompletionTaskbarFlash)}
        >
          <span
            className={`absolute top-0.5 left-0 w-4 h-4 rounded-full bg-white transition-transform ${
              config.aiCompletionTaskbarFlash ? 'translate-x-[18px]' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>

      <div className="px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] mb-6 space-y-2">
        <div className="text-base text-[var(--text-primary)]">Mini-Term 内 Codex 启动模式</div>
        <div className="text-sm text-[var(--text-muted)] leading-relaxed">
          只影响你在 Mini-Term 终端里输入的 <span className="font-mono">codex</span> 命令，不改系统 Terminal。用于减少会话里反复的文件/命令审批。
        </div>
        <select
          className="w-full bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1.5 text-base outline-none focus:border-[var(--accent)]"
          value={config.codexPermissionMode ?? 'inherit'}
          onChange={(e) => handleCodexPermissionModeChange(e.target.value as CodexPermissionMode)}
        >
          <option value="inherit">沿用 Codex 默认审批</option>
          <option value="approve-for-me">自动审批（approve-for-me）</option>
          <option value="full-access">一次性全放开（never + danger-full-access）</option>
        </select>
        <div className="text-xs text-[var(--text-muted)] leading-relaxed">
          切换后对新开的终端生效。已打开的 Codex 会话不会被强制修改。
        </div>
      </div>

      {/* 外部编辑器 */}
      <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">
        外部编辑器
      </div>

      <div className="px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] mb-6 space-y-2">
        <div className="text-base text-[var(--text-primary)]">VS Code 可执行文件</div>
        <div className="text-sm text-[var(--text-muted)]">
          文件树右上角「用 VS Code 打开」按钮将使用此可执行文件
        </div>
        <div className="flex gap-2 items-center">
          <input
            type="text"
            className="flex-1 bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base outline-none focus:border-[var(--accent)] font-mono"
            placeholder="例如 C:\Users\xxx\AppData\Local\Programs\Microsoft VS Code\Code.exe"
            value={vscodePathDraft}
            onChange={(e) => setVscodePathDraft(e.target.value)}
            onBlur={() => persistVscodePath(vscodePathDraft)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur();
              }
            }}
          />
          <button
            type="button"
            className="px-3 py-1 text-base bg-[var(--bg-elevated)] text-[var(--text-secondary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] hover:border-[var(--accent)] hover:text-[var(--accent)] transition-all flex-shrink-0"
            onClick={handleBrowseVscodePath}
          >
            浏览…
          </button>
        </div>
      </div>

      <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">
        字体大小
      </div>

      <FontSizeSlider
        label="界面字体大小"
        value={config.uiFontSize ?? 13}
        min={10}
        max={20}
        onChange={handleUiFontSizeChange}
      />

      <FontSizeSlider
        label="终端字体大小"
        value={config.terminalFontSize ?? 14}
        min={10}
        max={24}
        onChange={handleTerminalFontSizeChange}
      />

      <div className="pt-3 text-sm text-[var(--text-muted)]">
        界面字体影响侧栏、标签页等 UI 元素 · 终端字体影响终端内文字显示
      </div>

      <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2 mt-6">
        终端字体
      </div>

      <div className="px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] mb-3 space-y-2">
        <div className="text-base text-[var(--text-primary)]">字体方案</div>
        <div className="text-sm text-[var(--text-muted)]">
          切换主字体；本机未安装的字体会自动回退。Powerline / 状态栏图标的 Nerd Font 兜底始终生效。
        </div>
        <select
          className="w-full bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1.5 text-base outline-none focus:border-[var(--accent)]"
          value={config.terminalFontPreset ?? 'system'}
          onChange={(e) => handleTerminalFontPresetChange(e.target.value)}
        >
          {FONT_PRESET_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      </div>

      {(config.terminalFontPreset ?? 'system') === 'custom' && (
        <div className="px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] mb-3 space-y-2">
          <div className="text-base text-[var(--text-primary)]">自定义字体</div>
          <div className="text-sm text-[var(--text-muted)]">
            可填多个字体（逗号分隔），按顺序回退。例如：<span className="font-mono">Cascadia Mono, JetBrains Mono</span>
          </div>
          <input
            type="text"
            className="w-full bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] px-2 py-1 text-base outline-none focus:border-[var(--accent)] font-mono"
            placeholder="Cascadia Mono, JetBrains Mono"
            value={config.terminalCustomFontFamily ?? ''}
            onChange={(e) => handleTerminalCustomFontChange(e.target.value)}
          />
        </div>
      )}
    </div>
  );
}

// ─── AboutSettings（关于页）───

function AboutSettings() {
  const [currentVersion, setCurrentVersion] = useState('');
  const [latest, setLatest] = useState<ReleaseInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    getVersion().then(setCurrentVersion);
  }, []);

  const checkUpdate = useCallback(async () => {
    setChecking(true);
    setError('');
    setLatest(null);
    try {
      const release = await checkForUpdate(currentVersion);
      if (release) {
        setLatest(release);
      } else {
        // 没有新版本，仍显示当前为最新
        setLatest({ version: currentVersion, url: '', publishedAt: '' });
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : '检查失败，请稍后重试');
    } finally {
      setChecking(false);
    }
  }, [currentVersion]);

  const hasUpdate = latest && compareVersions(latest.version, currentVersion) > 0;

  return (
    <div className="space-y-6">
      <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">
        版本信息
      </div>

      {/* 当前版本 */}
      <div className="flex items-center gap-3 px-4 py-3 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)]">
        <span className="text-base text-[var(--text-secondary)]">当前版本</span>
        <span className="font-mono text-base text-[var(--accent)]">v{currentVersion}</span>
      </div>

      {/* 检查更新按钮 */}
      <button
        className="w-full py-2.5 border border-[var(--border-default)] rounded-[var(--radius-md)] text-base text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)] transition-all disabled:opacity-50 disabled:cursor-not-allowed"
        onClick={checkUpdate}
        disabled={checking}
      >
        {checking ? '正在检查...' : '检查更新'}
      </button>

      {/* 检查结果 */}
      {error && (
        <div className="px-4 py-3 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--color-error)]/30 text-sm text-[var(--color-error)]">
          {error}
        </div>
      )}

      {latest && (
        <div className={`px-4 py-3 rounded-[var(--radius-md)] bg-[var(--bg-base)] border ${hasUpdate ? 'border-[var(--accent)]/50' : 'border-[var(--border-subtle)]'}`}>
          {hasUpdate ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <span className="text-base text-[var(--text-primary)]">发现新版本</span>
                <span className="font-mono text-base text-[var(--accent)]">{latest.version}</span>
              </div>
              <div className="text-sm text-[var(--text-muted)]">
                发布于 {new Date(latest.publishedAt).toLocaleDateString('zh-CN')}
              </div>
              <button
                className="w-full py-2 bg-[var(--accent)] text-[var(--bg-base)] rounded-[var(--radius-sm)] text-base font-medium hover:opacity-90 transition-opacity"
                onClick={() => openUrl(latest.url)}
              >
                前往 GitHub 下载
              </button>
            </div>
          ) : (
            <div className="text-base text-[var(--text-secondary)]">
              已是最新版本
            </div>
          )}
        </div>
      )}

      <div className="pt-3 text-sm text-[var(--text-muted)]">
        点击检查更新从 GitHub 获取最新版本信息
      </div>
    </div>
  );
}

// ─── ShortcutsSettings（快捷键页）───

const SHORTCUT_GROUPS: { title: string; items: { keys: string; desc: string }[] }[] = [
  {
    title: '终端操作',
    items: [
      { keys: 'Ctrl + Shift + C', desc: '复制终端选中文本' },
      { keys: 'Ctrl + Shift + V', desc: '粘贴到终端' },
    ],
  },
];

function ShortcutsSettings() {
  return (
    <div className="space-y-6">
      {SHORTCUT_GROUPS.map((group) => (
        <div key={group.title}>
          <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">
            {group.title}
          </div>
          <div className="space-y-1">
            {group.items.map((item) => (
              <div
                key={item.keys}
                className="flex items-center justify-between px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)]"
              >
                <span className="text-base text-[var(--text-primary)]">{item.desc}</span>
                <kbd className="px-2 py-0.5 rounded-[var(--radius-sm)] bg-[var(--bg-elevated)] border border-[var(--border-default)] text-sm font-mono text-[var(--text-secondary)]">
                  {item.keys}
                </kbd>
              </div>
            ))}
          </div>
        </div>
      ))}
      <div className="pt-3 text-sm text-[var(--text-muted)]">
        终端内快捷键仅在终端获得焦点时生效
      </div>
    </div>
  );
}

// ─── HookSettings（AI Hook 集成页）───
//
// 让 mini-term 通过 Claude Code / Codex / Antigravity / Gemini CLI 官方 hook 系统接收事件，
// 实现"事件级"精确状态感知（PreToolUse → ai-thinking、Stop → ai-complete 等），
// 取代纯启发式（spinner 检测 + 字节流活跃度）的偶尔误判和冷启动延迟。

type HookProvider = keyof HookConfigSnippet;

function HookSettings() {
  const config = useAppStore((s) => s.config);
  const setConfig = useAppStore((s) => s.setConfig);
  const enabled = config.hookEnabled ?? false;

  const [status, setStatus] = useState<{ port: number; running: boolean } | null>(null);
  const [snippet, setSnippet] = useState<HookConfigSnippet | null>(null);
  const [activeTab, setActiveTab] = useState<HookProvider>('claude');
  const [pending, setPending] = useState(false);
  const [log, setLog] = useState('');

  const refreshStatus = useCallback(async () => {
    try {
      const info = await invoke<{ port: number; running: boolean }>('get_hook_status');
      setStatus(info);
    } catch (e) {
      setStatus(null);
    }
  }, []);

  const refreshSnippet = useCallback(async () => {
    try {
      const snip = await invoke<HookConfigSnippet>('get_hook_config_snippet');
      setSnippet(snip);
    } catch (e) {
      setLog(`获取配置片段失败: ${String(e)}`);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    void refreshSnippet();
  }, [refreshStatus, refreshSnippet]);

  const handleToggleEnabled = useCallback(async (next: boolean) => {
    setPending(true);
    try {
      await invoke('toggle_hook_server', { enabled: next });
      const cur = useAppStore.getState().config;
      const newConfig = { ...cur, hookEnabled: next };
      setConfig(newConfig);
      await invoke('save_config', { config: newConfig });
      await refreshStatus();
      setLog(next ? 'Hook server 已启动' : 'Hook server 已停止');
    } catch (e) {
      setLog(`切换 Hook server 失败: ${String(e)}`);
    } finally {
      setPending(false);
    }
  }, [setConfig, refreshStatus]);

  const handleRegister = useCallback(async () => {
    setPending(true);
    try {
      const msg = await invoke<string>('register_ai_hooks');
      setLog(msg);
    } catch (e) {
      setLog(`注册失败: ${String(e)}`);
    } finally {
      setPending(false);
    }
  }, []);

  const handleUnregister = useCallback(async () => {
    setPending(true);
    try {
      const msg = await invoke<string>('unregister_ai_hooks');
      setLog(msg);
    } catch (e) {
      setLog(`卸载失败: ${String(e)}`);
    } finally {
      setPending(false);
    }
  }, []);

  const handleCopy = useCallback(async (text: string) => {
    try {
      await writeText(text);
      setLog('已复制到剪贴板');
    } catch (e) {
      setLog(`复制失败: ${String(e)}`);
    }
  }, []);

  const tabBtn = (key: HookProvider, label: string) => (
    <button
      type="button"
      onClick={() => setActiveTab(key)}
      className={`px-3 py-1.5 text-sm rounded-[var(--radius-sm)] transition-colors ${
        activeTab === key
          ? 'bg-[var(--accent)] text-[var(--bg-base)]'
          : 'bg-[var(--bg-base)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
      }`}
    >
      {label}
    </button>
  );

  const dimmed = enabled ? '' : 'opacity-40 pointer-events-none';

  return (
    <div className="space-y-6">
      {/* 启用开关 */}
      <div>
        <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">
          Hook Server
        </div>
        <div className="flex items-center justify-between px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)]">
          <div className="flex flex-col">
            <span className="text-base text-[var(--text-primary)]">启用 AI Hook 事件接收</span>
            <span className="text-sm text-[var(--text-muted)] mt-0.5">
              开启后绑定 127.0.0.1:23456 接收 Claude/Codex/Antigravity/Gemini hook 事件。Windows 首次启动会弹出防火墙授权。
            </span>
          </div>
          <button
            type="button"
            disabled={pending}
            onClick={() => handleToggleEnabled(!enabled)}
            className={`relative w-9 h-5 rounded-full transition-colors flex-shrink-0 ${
              enabled ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]'
            } ${pending ? 'opacity-50' : ''}`}
          >
            <span
              className={`absolute top-0.5 left-0 w-4 h-4 rounded-full bg-white transition-transform ${
                enabled ? 'translate-x-[18px]' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>
        {status && (
          <div className="mt-2 text-sm text-[var(--text-muted)]">
            服务器状态: {status.running ? <span className="text-green-400">运行中</span> : <span>未启动</span>}
            {status.running && status.port > 0 && <span>，监听端口 {status.port}</span>}
          </div>
        )}
      </div>

      {/* 注册/卸载按钮 */}
      <div className={dimmed}>
        <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">
          一键管理 Hook 配置
        </div>
        <div className="flex gap-3">
          <button
            type="button"
            disabled={pending}
            onClick={handleRegister}
            className="px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent)] text-[var(--bg-base)] text-base hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            注册到 Claude / Codex / Antigravity / Gemini
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={handleUnregister}
            className="px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--bg-base)] border border-[var(--border-default)] text-[var(--text-primary)] text-base hover:bg-[var(--border-subtle)] transition-colors disabled:opacity-50"
          >
            卸载所有
          </button>
        </div>
        <div className="mt-2 text-sm text-[var(--text-muted)]">
          注册会写入 ~/.claude/settings.json、~/.codex/hooks.json、~/.gemini/config/hooks.json、~/.gemini/settings.json，已有 hook 会被保留，仅替换 mini-term 自己的条目。
        </div>
      </div>

      {/* 配置片段展示 */}
      {snippet && (
        <div>
          <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">
            手动粘贴片段（高级）
          </div>
          <div className="flex flex-wrap gap-2 mb-2">
            {tabBtn('claude', 'Claude Code')}
            {tabBtn('codex', 'Codex')}
            {tabBtn('antigravity', 'Antigravity CLI')}
            {tabBtn('gemini', 'Gemini CLI')}
            {snippet.remote && tabBtn('remote', '远端 SSH / WSL')}
          </div>

          {activeTab === 'claude' && (
            <SnippetBlock
              file={snippet.claude.file}
              content={snippet.claude.content}
              onCopy={handleCopy}
            />
          )}

          {activeTab === 'codex' && (
            <div className="space-y-3">
              {snippet.codex.files.map((f) => (
                <SnippetBlock
                  key={f.file}
                  file={f.file}
                  content={f.content}
                  note={f.note}
                  onCopy={handleCopy}
                />
              ))}
            </div>
          )}

          {activeTab === 'antigravity' && (
            <SnippetBlock
              file={snippet.antigravity.file}
              content={snippet.antigravity.content}
              onCopy={handleCopy}
            />
          )}

          {activeTab === 'gemini' && (
            <SnippetBlock
              file={snippet.gemini.file}
              content={snippet.gemini.content}
              onCopy={handleCopy}
            />
          )}

          {activeTab === 'remote' && snippet.remote && (
            <SnippetBlock
              file={snippet.remote.file}
              content={snippet.remote.content}
              onCopy={handleCopy}
            />
          )}
        </div>
      )}

      {log && (
        <div className="text-sm text-[var(--text-muted)] px-3 py-2 rounded-[var(--radius-sm)] bg-[var(--bg-base)] border border-[var(--border-subtle)] whitespace-pre-wrap font-mono">
          {log}
        </div>
      )}
    </div>
  );
}

function SnippetBlock({
  file,
  content,
  note,
  onCopy,
}: {
  file: string;
  content: string;
  note?: string;
  onCopy: (text: string) => void;
}) {
  return (
    <div className="rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 border-b border-[var(--border-subtle)]">
        <code className="text-sm text-[var(--text-primary)]">{file}</code>
        <button
          type="button"
          onClick={() => onCopy(content)}
          className="text-sm text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
        >
          复制
        </button>
      </div>
      {note && (
        <div className="px-3 py-1.5 text-sm text-[var(--text-muted)] border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
          {note}
        </div>
      )}
      <pre className="px-3 py-2 text-sm font-mono text-[var(--text-secondary)] overflow-x-auto max-h-64 overflow-y-auto whitespace-pre">
        {content}
      </pre>
    </div>
  );
}

// ─── DiagnosticsSettings（诊断页）───

function DiagnosticsSettings() {
  const config = useAppStore((s) => s.config);
  const setConfig = useAppStore((s) => s.setConfig);
  const [status, setStatus] = useState('');
  const [logPath, setLogPath] = useState('');

  const loadLogPath = useCallback(async () => {
    try {
      const path = await invoke<string>('get_perf_log_path');
      setLogPath(path);
      return path;
    } catch {
      return '';
    }
  }, []);

  useEffect(() => {
    loadLogPath();
  }, [loadLogPath]);

  const handleCopyLog = useCallback(async () => {
    try {
      const content = await invoke<string>('read_perf_log');
      await writeText(content || '(empty perf.log)');
      setStatus('已复制诊断日志到剪贴板');
    } catch (err) {
      setStatus(`复制失败：${String(err)}`);
    }
  }, []);

  const handleClearLog = useCallback(async () => {
    try {
      await invoke('clear_perf_log');
      setStatus('已清空诊断日志');
    } catch (err) {
      setStatus(`清空失败：${String(err)}`);
    }
  }, []);

  const handleRevealLog = useCallback(async () => {
    const path = logPath || await loadLogPath();
    if (!path) return;
    try {
      await revealItemInDir(path);
      setStatus('已在 Finder 中定位诊断日志');
    } catch (err) {
      setStatus(`打开失败：${String(err)}`);
    }
  }, [loadLogPath, logPath]);

  const handleTerminalDisableWebglChange = useCallback((disabled: boolean) => {
    const newConfig = { ...useAppStore.getState().config, terminalDisableWebgl: disabled };
    setConfig(newConfig);
    updateAllTerminalWebgl(disabled);
    invoke('save_config', { config: newConfig });
    setStatus(disabled
      ? '已禁用 WebGL；现有和新建终端都会使用非 WebGL 渲染'
      : '已启用 WebGL；现有和新建终端都会优先使用 WebGL');
  }, [setConfig]);

  const handleSnapshot = useCallback(() => {
    window.dispatchEvent(new CustomEvent('mini-term-terminal-snapshot', { detail: { reason: 'manual-diagnostics' } }));
    setStatus('已记录当前终端渲染快照，请复制日志发给我');
  }, []);

  return (
    <div className="space-y-6">
      <div className="text-base text-[var(--text-muted)] uppercase tracking-[0.1em] mb-2">
        诊断日志
      </div>

      <div className="px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-base)] border border-[var(--border-subtle)] space-y-3">
        <div>
          <div className="text-base text-[var(--text-primary)]">终端渲染诊断</div>
          <div className="text-sm text-[var(--text-muted)]">
            正式版会记录低频摘要：PTY 输出批次、UTF-8 边界、xterm 写入、WebGL/DOM、字体、fit 尺寸等；不会记录终端正文内容。
          </div>
        </div>

        <div className="flex items-center justify-between px-3 py-2.5 rounded-[var(--radius-md)] bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
          <div>
            <div className="text-base text-[var(--text-primary)]">禁用 WebGL 终端渲染</div>
            <div className="text-sm text-[var(--text-muted)]">
              复制正常但屏幕乱码时优先打开；用非 WebGL 渲染避开 GPU 字形纹理问题。
            </div>
          </div>
          <button
            className={`relative w-9 h-5 rounded-full transition-colors ${
              config.terminalDisableWebgl ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]'
            }`}
            onClick={() => handleTerminalDisableWebglChange(!config.terminalDisableWebgl)}
          >
            <span
              className={`absolute top-0.5 left-0 w-4 h-4 rounded-full bg-white transition-transform ${
                config.terminalDisableWebgl ? 'translate-x-[18px]' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>

        <div className="text-xs font-mono text-[var(--text-muted)] break-all">
          {logPath || '正在读取日志路径…'}
        </div>

        <div className="flex gap-2">
          <button
            className="px-3 py-1 text-base bg-[var(--bg-elevated)] text-[var(--text-secondary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] hover:border-[var(--accent)] hover:text-[var(--accent)] transition-all"
            onClick={handleSnapshot}
          >
            记录当前快照
          </button>
          <button
            className="px-3 py-1 text-base bg-[var(--accent)] text-[var(--bg-base)] rounded-[var(--radius-sm)] hover:opacity-90 transition-opacity"
            onClick={handleCopyLog}
          >
            复制日志
          </button>
          <button
            className="px-3 py-1 text-base bg-[var(--bg-elevated)] text-[var(--text-secondary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] hover:border-[var(--accent)] hover:text-[var(--accent)] transition-all"
            onClick={handleRevealLog}
          >
            在 Finder 中显示
          </button>
          <button
            className="px-3 py-1 text-base bg-[var(--bg-elevated)] text-[var(--text-secondary)] border border-[var(--border-default)] rounded-[var(--radius-sm)] hover:border-[var(--color-error)] hover:text-[var(--color-error)] transition-all"
            onClick={handleClearLog}
          >
            清空日志
          </button>
        </div>

        {status && (
          <div className="text-sm text-[var(--text-muted)]">{status}</div>
        )}
      </div>
    </div>
  );
}

// ─── SettingsModal（主弹窗）───

const MENU_ITEMS: { key: SettingsPage; label: string }[] = [
  { key: 'terminal', label: '终端设置' },
  { key: 'ssh-bridge', label: 'SSH 图片桥接' },
  { key: 'system', label: '系统设置' },
  { key: 'hook', label: 'AI Hook 集成' },
  { key: 'shortcuts', label: '快捷键' },
  { key: 'diagnostics', label: '诊断日志' },
  { key: 'about', label: '关于' },
];

export function SettingsModal({ open, onClose, initialPage = 'terminal' }: Props) {
  const [activePage, setActivePage] = useState<SettingsPage>('terminal');

  useEffect(() => {
    if (open) setActivePage(initialPage);
  }, [open, initialPage]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" onClick={onClose}>
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" />
      <div
        className="relative w-[640px] max-h-[80vh] bg-[var(--bg-surface)] border border-[var(--border-strong)] rounded-[var(--radius-md)] shadow-[var(--shadow-overlay)] flex flex-col overflow-hidden animate-slide-in"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶栏 */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border-subtle)]">
          <h2 className="text-lg font-semibold text-[var(--text-primary)]">设置</h2>
          <button
            className="text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors text-lg leading-none"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        {/* 左右布局 */}
        <div className="flex flex-1 overflow-hidden">
          {/* 左侧菜单 */}
          <div className="w-[160px] flex-shrink-0 border-r border-[var(--border-subtle)] py-3 px-2 space-y-0.5">
            {MENU_ITEMS.map((item) => (
              <div
                key={item.key}
                className={`flex items-center gap-2 px-3 py-2 rounded-[var(--radius-sm)] cursor-pointer text-base transition-all duration-150 ${
                  activePage === item.key
                    ? 'bg-[var(--accent-subtle)] text-[var(--accent)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--border-subtle)]'
                }`}
                onClick={() => setActivePage(item.key)}
              >
                {activePage === item.key && (
                  <span className="w-0.5 h-4 rounded-full bg-[var(--accent)] flex-shrink-0" />
                )}
                <span>{item.label}</span>
              </div>
            ))}
          </div>

          {/* 右侧内容 */}
          <div className="flex-1 overflow-y-auto px-5 py-4">
            {activePage === 'terminal' && <TerminalSettings />}
            {activePage === 'ssh-bridge' && <SshImageBridgeSettings />}
            {activePage === 'system' && <SystemSettings />}
            {activePage === 'hook' && <HookSettings />}
            {activePage === 'shortcuts' && <ShortcutsSettings />}
            {activePage === 'diagnostics' && <DiagnosticsSettings />}
            {activePage === 'about' && <AboutSettings />}
          </div>
        </div>
      </div>
    </div>
  );
}
