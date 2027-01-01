import { useState, useEffect, useCallback, useRef } from 'react';
import { Allotment } from 'allotment';
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { openUrl } from '@tauri-apps/plugin-opener';
import { ask } from '@tauri-apps/plugin-dialog';
import { useAppStore, restoreLayout, flushLayoutToConfig, initExpandedDirs, flushExpandedDirsToConfig, persistConfig } from './store';
import { TerminalArea } from './components/TerminalArea';
import { ProjectList } from './components/ProjectList';
import { FileTree } from './components/FileTree';
import { GitHistory } from './components/GitHistory';
import { SettingsModal } from './components/SettingsModal';
import { SshImageBridgeSelect } from './components/SshImageBridgeSelect';
import { SearchModal } from './components/SearchModal';
import { ToastContainer } from './components/ToastContainer';
import { useTauriEvent } from './hooks/useTauriEvent';
import { checkForUpdate, type ReleaseInfo } from './utils/updateChecker';
import { applyTheme } from './utils/themeManager';
import { clearAiPty, markAiPty } from './utils/terminalCache';
import type { AppConfig, HookSetupStatus, PtyStatusChangePayload, PtyExitPayload, PaneStatus, AiProvider } from './types';

// ─── Debug experiment switches ─────────────────────────────────
// 将其中一个改为 true 做 A/B 对比，找到主卡点后恢复 false
/** true = 右侧只渲染当前项目的 TerminalArea（不保活其他项目），测试 TerminalArea 保活是否是卡顿主因 */
const DEBUG_ONLY_RENDER_ACTIVE_TERMINAL = false;
// ───────────────────────────────────────────────────────────────

export function App() {
  const [configLoaded, setConfigLoaded] = useState(false);
  const [RemotePanel, setRemotePanel] = useState<React.ComponentType | null>(null);
  useEffect(() => {
    if (import.meta.env.VITE_MINITERM_REMOTE === '0' || !('__TAURI_INTERNALS__' in window)) return;
    let active = true;
    void invoke<boolean>('remote_available').then(async available => {
      if (!available || !active) return;
      const panel = await import('./RemotePanel');
      if (active) setRemotePanel(() => panel.RemotePanel);
    }).catch(() => console.warn('MiniTerm Remote unavailable'));
    return () => { active = false; };
  }, []);
  const [configOpen, setConfigOpen] = useState(false);
  const [configInitialPage, setConfigInitialPage] = useState<'terminal' | 'system' | 'hook' | 'shortcuts' | 'diagnostics' | 'about'>('terminal');
  const [currentVersion, setCurrentVersion] = useState('');
  const [updateInfo, setUpdateInfo] = useState<ReleaseInfo | null>(null);
  const [accessReadyProjectId, setAccessReadyProjectId] = useState<string | null>(null);
  const [hookSetupStatus, setHookSetupStatus] = useState<HookSetupStatus | null>(null);
  const [hookFixBusy, setHookFixBusy] = useState(false);
  const [hookNoticeDismissed, setHookNoticeDismissed] = useState(false);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const projectSelectionRevision = useAppStore((s) => s.projectSelectionRevision);
  const config = useAppStore((s) => s.config);
  const setConfig = useAppStore((s) => s.setConfig);
  const updatePaneStatusByPty = useAppStore((s) => s.updatePaneStatusByPty);
  const restoredProjectsRef = useRef(new Set<string>());
  const activeProject = config.projects.find((p) => p.id === activeProjectId) ?? null;
  const activeProjectReady = !activeProjectId || accessReadyProjectId === activeProjectId;
  const searchModalOpen = useAppStore((s) => s.searchModalOpen);
  const setSearchModalOpen = useAppStore((s) => s.setSearchModalOpen);

  useEffect(() => {
    invoke<AppConfig>('load_config').then((cfg) => {
      setConfig(cfg);
      // 应用 UI 字体大小
      if (cfg.uiFontSize) {
        document.documentElement.style.fontSize = `${cfg.uiFontSize}px`;
      }
      const { projectStates } = useAppStore.getState();
      const newStates = new Map(projectStates);
      for (const p of cfg.projects) {
        if (!newStates.has(p.id)) {
          newStates.set(p.id, { id: p.id, tabs: [], activeTabId: '', layoutHydrated: false });
        }
      }
      useAppStore.setState({
        projectStates: newStates,
        activeProjectId: cfg.projects[0]?.id ?? null,
      });

      // 恢复各项目的展开目录状态
      for (const p of cfg.projects) {
        initExpandedDirs(p.id, p.expandedDirs ?? []);
      }

      applyTheme(cfg.theme ?? 'auto');
      setConfigLoaded(true);
    });
  }, []);

  const refreshHookSetupStatus = useCallback(async () => {
    try {
      const status = await invoke<HookSetupStatus>('get_hook_setup_status');
      setHookSetupStatus(status);
    } catch {
      setHookSetupStatus(null);
    }
  }, []);

  useEffect(() => {
    if (!configLoaded) return;
    if (!activeProject) {
      setAccessReadyProjectId(null);
      return;
    }

    let cancelled = false;
    setAccessReadyProjectId(null);

    (async () => {
      try {
        await invoke('prepare_project_access', { path: activeProject.path });
      } catch (err) {
        console.error('prepare_project_access failed:', err);
      }

      if (!cancelled) {
        setAccessReadyProjectId(activeProject.id);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [configLoaded, activeProject?.id, activeProject?.path]);

  useEffect(() => {
    if (!configLoaded || !activeProjectReady || !activeProject) return;
    if (!activeProject.savedLayout || activeProject.savedLayout.tabs.length === 0) return;
    if (restoredProjectsRef.current.has(activeProject.id)) return;

    restoredProjectsRef.current.add(activeProject.id);
    restoreLayout(activeProject.id, activeProject.savedLayout, activeProject.path, config)
      .catch((err) => {
        console.error('restoreLayout failed:', err);
      });
  }, [
    configLoaded,
    activeProjectReady,
    activeProject?.id,
    activeProject?.path,
    activeProject?.savedLayout,
    config,
  ]);

  // Ctrl+Shift+F 打开/关闭搜索弹窗
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key === 'F') {
        e.preventDefault();
        const { searchModalOpen: isOpen, setSearchModalOpen: setOpen } = useAppStore.getState();
        setOpen(!isOpen);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // 主题变化时应用新主题
  useEffect(() => {
    applyTheme(config.theme ?? 'auto');
  }, [config.theme]);

  // 启动时获取版本号并检查更新
  useEffect(() => {
    getVersion().then((ver) => {
      setCurrentVersion(ver);
      checkForUpdate(ver).then((release) => {
        if (release) setUpdateInfo(release);
      }).catch(() => {});
    });
  }, []);

  useEffect(() => {
    if (!configLoaded) return;
    void refreshHookSetupStatus();
  }, [configLoaded, refreshHookSetupStatus]);

  const openHookSettings = useCallback(() => {
    setConfigInitialPage('hook');
    setConfigOpen(true);
  }, []);

  const handleRepairHooks = useCallback(async () => {
    setHookFixBusy(true);
    try {
      if (!(config.hookEnabled ?? false)) {
        await invoke('toggle_hook_server', { enabled: true });
        const newConfig = { ...useAppStore.getState().config, hookEnabled: true };
        setConfig(newConfig);
        await invoke('save_config', { config: newConfig });
      }
      await invoke('register_ai_hooks');
      await refreshHookSetupStatus();
      setHookNoticeDismissed(false);
    } catch (err) {
      console.error('repair hooks failed:', err);
      openHookSettings();
    } finally {
      setHookFixBusy(false);
    }
  }, [config.hookEnabled, openHookSettings, refreshHookSetupStatus, setConfig]);

  const hookMonitoringReady = (config.hookEnabled ?? false)
    && !!hookSetupStatus?.hookBinaryReady
    && !!hookSetupStatus?.serverRunning
    && !!hookSetupStatus?.claudeRegistered
    && !!hookSetupStatus?.codexRegistered
    && !!hookSetupStatus?.codexFeatureEnabled;
  const showHookBanner = import.meta.env.VITE_MINITERM_REMOTE !== '1' && configLoaded
    && !hookNoticeDismissed
    && !hookMonitoringReady;

  const hookBannerMessage = !hookSetupStatus?.hookBinaryReady
    ? 'AI Hook helper 未就绪，Claude / Codex 状态会退回到启发式监控。'
    : !(config.hookEnabled ?? false) || !hookSetupStatus?.serverRunning
    ? 'AI Hook server 未启动，Claude / Codex 状态会退回到启发式监控。'
    : !hookSetupStatus?.claudeRegistered
    ? 'Claude Code 尚未注册到 Mini-Term Hook，当前状态监控不够准。'
    : !hookSetupStatus?.codexRegistered || !hookSetupStatus?.codexFeatureEnabled
    ? 'Codex Hook 尚未完全接通，当前状态监控不够准。'
    : 'AI Hook 未完全接通，当前状态监控不够准。';

  useTauriEvent<PtyStatusChangePayload>('pty-status-change', useCallback((payload) => {
    console.log('[fe-status]', payload.ptyId, payload.status, payload.provider ?? '(no provider)');
    markAiPty(
      payload.ptyId,
      typeof payload.status === 'string' && payload.status.startsWith('ai-'),
      payload.provider ? (payload.provider as AiProvider) : undefined,
    );
    updatePaneStatusByPty(
      payload.ptyId,
      payload.status as PaneStatus,
      payload.provider ? (payload.provider as AiProvider) : undefined,
    );
  }, [updatePaneStatusByPty]));

  useTauriEvent<PtyExitPayload>('pty-exit', useCallback((payload) => {
    clearAiPty(payload.ptyId);
    if (payload.exitCode !== 0) {
      updatePaneStatusByPty(payload.ptyId, 'error');
    }
  }, [updatePaneStatusByPty]));

  // 关闭窗口时二次确认并保存布局
  useEffect(() => {
    const appWindow = getCurrentWindow();
    const unlisten = appWindow.onCloseRequested(async (event) => {
      event.preventDefault();
      const confirmed = await ask('确定要关闭 Mini-Term 吗？', { title: '关闭确认', kind: 'warning' });
      if (!confirmed) return;
      const { projectStates } = useAppStore.getState();
      for (const projectId of projectStates.keys()) {
        flushLayoutToConfig(projectId);
        flushExpandedDirsToConfig(projectId);
      }
      // flush 只更新 store，最后统一写一次磁盘
      await persistConfig().catch(() => {});
      appWindow.destroy();
    });
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  // 切换项目时保存前一个项目的布局，并记录性能埋点
  const prevProjectRef = useRef<string | null>(null);
  useEffect(() => {
    const from = prevProjectRef.current;
    const to = activeProjectId;
    if (from && from !== to) {
      const t0 = performance.now();
      // switch_start：切换动作发起时刻
      invoke('log_perf_from_frontend', {
        scope: 'switch_start',
        details: `from=${from} | to=${to ?? 'null'}`,
      }).catch(() => {});
      // switch_paint_done：双 rAF 后首屏绘制完成估算
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const costMs = Math.round(performance.now() - t0);
          invoke('log_perf_from_frontend', {
            scope: 'switch_paint_done',
            details: `to=${to ?? 'null'} | cost_ms=${costMs}`,
          }).catch(() => {});
        });
      });
      flushLayoutToConfig(from);
      flushExpandedDirsToConfig(from);
      persistConfig();
    }
    prevProjectRef.current = to;
  }, [activeProjectId]);

  // 防抖保存布局尺寸
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const saveLayoutSizes = useCallback((sizes: number[]) => {
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      const cfg = useAppStore.getState().config;
      const newConfig = { ...cfg, layoutSizes: sizes };
      setConfig(newConfig);
      invoke('save_config', { config: newConfig });
    }, 500);
  }, [setConfig]);

  const saveMidTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const saveMiddleColumnSizes = useCallback((sizes: number[]) => {
    clearTimeout(saveMidTimer.current);
    saveMidTimer.current = setTimeout(() => {
      const cfg = useAppStore.getState().config;
      const newConfig = { ...cfg, middleColumnSizes: sizes };
      setConfig(newConfig);
      invoke('save_config', { config: newConfig });
    }, 500);
  }, [setConfig]);

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-4 px-4 py-2 bg-[var(--bg-elevated)] border-b border-[var(--border-subtle)] text-xs select-none"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}>
        <span className="font-semibold tracking-wide text-[var(--accent)] text-sm" style={{ fontFamily: "'DM Sans', sans-serif", letterSpacing: '0.05em' }}>
          MINI-TERM
        </span>
        {currentVersion && (
          <span className="text-[10px] text-[var(--text-muted)] font-mono">v{currentVersion}</span>
        )}
        {updateInfo && (
          <span
            className="text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--accent)]/15 text-[var(--accent)] cursor-pointer hover:bg-[var(--accent)]/25 transition-colors"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            onClick={() => openUrl(updateInfo.url)}
            title={`新版本 ${updateInfo.version} 可用，点击前往下载`}
          >
            新版本 {updateInfo.version}
          </span>
        )}
        <div className="w-px h-3.5 bg-[var(--border-default)]" />
        <div className="flex items-center gap-3 text-[var(--text-muted)]" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
          <span className="cursor-pointer hover:text-[var(--text-primary)] transition-colors duration-150" onClick={() => {
            setConfigInitialPage('terminal');
            setConfigOpen(true);
          }}>设置</span>
          {configLoaded && RemotePanel && <RemotePanel />}
        </div>
        <div className="flex-1" />
        {configLoaded && (config.sshImageBridges?.length ?? 0) > 0 && (
          <div style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
            <SshImageBridgeSelect compact />
          </div>
        )}
      </div>

      {showHookBanner && (
        <div className="hook-banner">
          <div className="hook-banner__text">
            <div className="hook-banner__title">AI 状态监控未接通 Hook</div>
            <div className="hook-banner__desc">{hookBannerMessage}</div>
          </div>
          <div className="hook-banner__actions">
            <button
              type="button"
              className="hook-banner__primary"
              onClick={() => void handleRepairHooks()}
              disabled={hookFixBusy}
            >
              {hookFixBusy ? '修复中…' : '一键修复'}
            </button>
            <button
              type="button"
              className="hook-banner__secondary"
              onClick={openHookSettings}
            >
              打开 Hook 设置
            </button>
            <button
              type="button"
              className="hook-banner__close"
              onClick={() => setHookNoticeDismissed(true)}
              title="稍后再说"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 overflow-hidden">
        {configLoaded ? <Allotment
          defaultSizes={config.layoutSizes ?? [200, 280, 1000]}
          onChange={saveLayoutSizes}
        >
          <Allotment.Pane minSize={140} maxSize={350}>
            <ProjectList />
          </Allotment.Pane>

          <Allotment.Pane minSize={180}>
            {activeProject && !activeProjectReady ? (
              <div className="h-full flex items-center justify-center bg-[var(--bg-surface)] text-sm text-[var(--text-muted)]">
                正在准备项目访问权限…
              </div>
            ) : (
              <Allotment
                vertical
                defaultSizes={config.middleColumnSizes ?? [300, 200]}
                onChange={saveMiddleColumnSizes}
              >
                <Allotment.Pane minSize={150}>
                  <FileTree key={`${activeProjectId}:${projectSelectionRevision}`} />
                </Allotment.Pane>
                <Allotment.Pane minSize={36}>
                  <GitHistory key={activeProjectId} />
                </Allotment.Pane>
              </Allotment>
            )}
          </Allotment.Pane>

          <Allotment.Pane>
            <div className="relative h-full">
              {DEBUG_ONLY_RENDER_ACTIVE_TERMINAL
                ? /* 实验模式：只渲染当前项目，不保活其他 TerminalArea */
                  config.projects
                    .filter((p) => p.id === activeProjectId)
                    .map((project) => (
                      <div key={project.id} className="absolute inset-0">
                        <TerminalArea projectId={project.id} projectPath={project.path} />
                      </div>
                    ))
                : /* 默认模式：全部挂载，仅 display 控制可见性（保活终端进程） */
                  config.projects.map((project) => (
                    <div
                      key={project.id}
                      className="absolute inset-0"
                      style={{ display: project.id === activeProjectId && activeProjectReady ? 'block' : 'none' }}
                    >
                      <TerminalArea projectId={project.id} projectPath={project.path} />
                    </div>
                  ))
              }
              {activeProject && !activeProjectReady && (
                <div className="absolute inset-0 bg-[var(--bg-terminal)] flex items-center justify-center text-[var(--text-muted)] text-sm">
                  正在准备项目访问权限…
                </div>
              )}
              {config.projects.length === 0 && (
                <div className="h-full bg-[var(--bg-terminal)] flex items-center justify-center text-[var(--text-muted)] text-sm">
                  请先在左栏添加项目
                </div>
              )}
            </div>
          </Allotment.Pane>
        </Allotment> : null}
      </div>
      <SettingsModal open={configOpen} onClose={() => setConfigOpen(false)} initialPage={configInitialPage} />
      <SearchModal open={searchModalOpen} onClose={() => setSearchModalOpen(false)} />
      <ToastContainer />
    </div>
  );
}
