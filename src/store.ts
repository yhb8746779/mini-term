import { collectTerminalPanes, pruneTerminals } from './utils/terminalCleanup';
import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window';
import type {
  AppConfig,
  ProjectConfig,
  ProjectGroup,
  ProjectState,
  TerminalTab,
  SplitNode,
  PaneState,
  PaneStatus,
  AiProvider,
  SavedPane,
  SavedSplitNode,
  SavedTab,
  SavedProjectLayout,
  AiCompletionNotification,
} from './types';
import {
  deepCloneTree,
  removeFromTree,
  insertIntoTree,
  updateGroupInTree,
  removeGroupAndPromoteChildren,
  removeProjectFromTree,
  migrateToTree,
  sortTreeByConversation,
} from './utils/projectTree';

// 生成唯一 ID
let idCounter = 0;
export const genId = () => `id-${Date.now()}-${++idCounter}`;

// 计算 Tab 聚合状态
const STATUS_PRIORITY: Record<PaneStatus, number> = {
  error: 5,
  'ai-awaiting-input': 4,
  'ai-generating': 3,
  'ai-thinking': 2,
  'ai-complete': 1,
  idle: 0,
};

function getHighestStatus(node: SplitNode): PaneStatus {
  if (node.type === 'leaf') {
    return node.panes.reduce<PaneStatus>((acc, p) => {
      return STATUS_PRIORITY[p.status] > STATUS_PRIORITY[acc] ? p.status : acc;
    }, 'idle');
  }
  return node.children.reduce<PaneStatus>((acc, child) => {
    const s = getHighestStatus(child);
    return STATUS_PRIORITY[s] > STATUS_PRIORITY[acc] ? s : acc;
  }, 'idle');
}

// 在 SplitNode 中更新指定 pane 的状态（同时更新 aiProvider）
function updatePaneStatus(node: SplitNode, ptyId: number, status: PaneStatus, provider?: AiProvider): SplitNode {
  if (node.type === 'leaf') {
    const idx = node.panes.findIndex((p) => p.ptyId === ptyId);
    if (idx >= 0) {
      const newPanes = [...node.panes];
      // Part D: 当 provider 缺失时清空 aiProvider，防止旧颜色残留。
      // 例外：error 是终态（进程已死），保留 aiProvider 供 ProjectList 错误归属展示。
      const providerUpdate = provider
        ? { aiProvider: provider }
        : status === 'error'
        ? {} // 保留现有 aiProvider，维持错误点的 provider 归属
        : { aiProvider: undefined as AiProvider | undefined };
      newPanes[idx] = { ...newPanes[idx], status, ...providerUpdate };
      return { ...node, panes: newPanes };
    }
    return node;
  }
  return {
    ...node,
    children: node.children.map((c) => updatePaneStatus(c, ptyId, status, provider)),
  };
}

// 收集所有 pane 的 ptyId
export function collectPtyIds(node: SplitNode): number[] {
  if (node.type === 'leaf') return node.panes.map((p) => p.ptyId);
  return node.children.flatMap(collectPtyIds);
}

// 查找 ptyId 所属的 pane（按 SplitNode 树深搜）
export function findPaneByPty(node: SplitNode, ptyId: number): PaneState | null {
  if (node.type === 'leaf') {
    return node.panes.find((p) => p.ptyId === ptyId) ?? null;
  }
  for (const child of node.children) {
    const found = findPaneByPty(child, ptyId);
    if (found) return found;
  }
  return null;
}

// 序列化 SplitNode 树（剥离运行时数据）
function serializeSplitNode(node: SplitNode): SavedSplitNode {
  if (node.type === 'leaf') {
    return { type: 'leaf', panes: node.panes.map((p) => ({ shellName: p.shellName, customTitle: p.customTitle })) };
  }
  return {
    type: 'split',
    direction: node.direction,
    children: node.children.map(serializeSplitNode),
    sizes: [...node.sizes],
  };
}

export function serializeLayout(ps: ProjectState): SavedProjectLayout {
  const tabs: SavedTab[] = ps.tabs.map((tab) => ({
    customTitle: tab.customTitle,
    splitLayout: serializeSplitNode(tab.splitLayout),
  }));
  const activeTabIndex = ps.tabs.findIndex((t) => t.id === ps.activeTabId);
  return { tabs, activeTabIndex: activeTabIndex >= 0 ? activeTabIndex : 0 };
}

// 反序列化：重建 SplitNode 树并创建 PTY
async function restoreSplitNode(
  saved: SavedSplitNode,
  projectPath: string,
  config: AppConfig,
): Promise<SplitNode | null> {
  if (saved.type === 'leaf') {
    // Backward compatibility: old format had `pane` (single), new has `panes` (array).
    // TODO: remove this compat shim once all users have migrated (added in v0.2.0).
    const savedPanes = saved.panes ?? [((saved as any).pane as SavedPane)].filter(Boolean);
    const panes: PaneState[] = [];
    for (const savedPane of savedPanes) {
      const shell =
        config.availableShells.find((s) => s.name === savedPane.shellName)
        ?? config.availableShells.find((s) => s.name === config.defaultShell)
        ?? config.availableShells[0];
      if (!shell) continue;
      try {
        const ptyId = await invoke<number>('create_pty', {
          shell: shell.command,
          args: shell.args ?? [],
          cwd: projectPath,
        });
        panes.push({ id: genId(), customTitle: savedPane.customTitle, shellName: shell.name, status: 'idle' as PaneStatus, ptyId });
      } catch (err) {
        // 启动时批量恢复，单个失败不阻塞其他 pane；仅记日志，便于 devtools 排查。
        console.error('[restoreSplitNode] create_pty failed', { shell: shell.command, cwd: projectPath, err });
      }
    }
    if (panes.length === 0) return null;
    return {
      type: 'leaf',
      panes,
      activePaneId: panes[0].id,
    };
  }

  const children: SplitNode[] = [];
  for (const child of saved.children) {
    const restored = await restoreSplitNode(child, projectPath, config);
    if (restored) children.push(restored);
  }
  if (children.length === 0) return null;
  if (children.length === 1) return children[0];
  return {
    type: 'split',
    direction: saved.direction,
    children,
    sizes: children.length === saved.sizes.length ? [...saved.sizes] : children.map(() => 100 / children.length),
  };
}

export async function restoreLayout(
  projectId: string,
  savedLayout: SavedProjectLayout,
  projectPath: string,
  config: AppConfig,
): Promise<void> {
  const tabs: TerminalTab[] = [];
  for (const savedTab of savedLayout.tabs) {
    const layout = await restoreSplitNode(savedTab.splitLayout, projectPath, config);
    if (layout) {
      tabs.push({
        id: genId(),
        customTitle: savedTab.customTitle,
        splitLayout: layout,
        status: 'idle',
      });
    }
  }
  if (tabs.length === 0) return;
  const activeTabId = tabs[savedLayout.activeTabIndex]?.id ?? tabs[0]?.id ?? '';
  useAppStore.setState((state) => {
    const newStates = new Map(state.projectStates);
    // A phone may already have opened a tab before the first local project selection.
    const live = state.projectStates.get(projectId);
    newStates.set(projectId, { id: projectId, tabs: [...tabs, ...(live?.tabs || [])],
      activeTabId: live?.activeTabId || activeTabId, layoutHydrated: true });
    return { projectStates: newStates };
  });
}

// 每个项目的展开目录集合（运行时状态）
const expandedDirsMap = new Map<string, Set<string>>();

export function initExpandedDirs(projectId: string, dirs: string[]) {
  expandedDirsMap.set(projectId, new Set(dirs));
}

export function isExpanded(projectId: string, path: string): boolean {
  return expandedDirsMap.get(projectId)?.has(path) ?? false;
}

export function toggleExpandedDir(projectId: string, path: string, expanded: boolean) {
  let set = expandedDirsMap.get(projectId);
  if (!set) {
    set = new Set();
    expandedDirsMap.set(projectId, set);
  }
  if (expanded) {
    set.add(path);
  } else {
    set.delete(path);
  }
  saveExpandedDirsToConfig(projectId);
}

// 保存展开目录到配置（防抖）
const saveExpandedTimers = new Map<string, ReturnType<typeof setTimeout>>();

function applyExpandedDirsToStore(projectId: string) {
  const { config } = useAppStore.getState();
  const dirs = Array.from(expandedDirsMap.get(projectId) ?? []);
  const newConfig = {
    ...config,
    projects: config.projects.map((p) =>
      p.id === projectId ? { ...p, expandedDirs: dirs } : p
    ),
  };
  useAppStore.getState().setConfig(newConfig);
}

function doSaveExpandedDirs(projectId: string) {
  applyExpandedDirsToStore(projectId);
  invoke('save_config', { config: useAppStore.getState().config });
}

function saveExpandedDirsToConfig(projectId: string) {
  const existing = saveExpandedTimers.get(projectId);
  if (existing) clearTimeout(existing);
  saveExpandedTimers.set(projectId, setTimeout(() => {
    saveExpandedTimers.delete(projectId);
    doSaveExpandedDirs(projectId);
  }, 500));
}

export function flushExpandedDirsToConfig(projectId: string) {
  const existing = saveExpandedTimers.get(projectId);
  if (existing) {
    clearTimeout(existing);
    saveExpandedTimers.delete(projectId);
  }
  applyExpandedDirsToStore(projectId);
}

// 每个项目独立的防抖 timer
const saveLayoutTimers = new Map<string, ReturnType<typeof setTimeout>>();

function applyLayoutToStore(projectId: string) {
  const { config, projectStates } = useAppStore.getState();
  const ps = projectStates.get(projectId);
  if (!ps || !ps.layoutHydrated) return;
  const savedLayout = serializeLayout(ps);
  const newConfig = {
    ...config,
    projects: config.projects.map((p) =>
      p.id === projectId ? { ...p, savedLayout } : p
    ),
  };
  useAppStore.getState().setConfig(newConfig);
}

function doSaveLayout(projectId: string) {
  applyLayoutToStore(projectId);
  invoke('save_config', { config: useAppStore.getState().config });
}

export function saveLayoutToConfig(projectId: string) {
  const existing = saveLayoutTimers.get(projectId);
  if (existing) clearTimeout(existing);
  saveLayoutTimers.set(projectId, setTimeout(() => {
    saveLayoutTimers.delete(projectId);
    doSaveLayout(projectId);
  }, 500));
}

// 立即保存（不防抖，用于 beforeunload / 项目切换）
export function flushLayoutToConfig(projectId: string) {
  const existing = saveLayoutTimers.get(projectId);
  if (existing) {
    clearTimeout(existing);
    saveLayoutTimers.delete(projectId);
  }
  applyLayoutToStore(projectId);
}

/** 将当前 store 中的 config 写入磁盘（返回 Promise） */
export function persistConfig() {
  return invoke('save_config', { config: useAppStore.getState().config });
}

function ensureTree(config: AppConfig): AppConfig {
  if (config.projectTree && config.projectTree.length > 0) return config;
  if (config.projectOrdering || config.projectGroups) {
    return { ...config, projectTree: migrateToTree(config), projectGroups: undefined, projectOrdering: undefined };
  }
  return { ...config, projectTree: config.projects.map((p) => p.id) };
}

interface AppStore {
  // 配置
  config: AppConfig;
  setConfig: (config: AppConfig) => void;

  // 项目
  activeProjectId: string | null;
  /** Every explicit project click refreshes Files, even when the ID stays the same. */
  projectSelectionRevision: number;
  projectStates: Map<string, ProjectState>;
  setActiveProject: (id: string) => void;
  addProject: (project: ProjectConfig) => void;
  removeProject: (id: string) => void;
  renameProject: (id: string, name: string) => void;

  // Tab
  addTab: (projectId: string, tab: TerminalTab) => void;
  removeTab: (projectId: string, tabId: string) => void;
  setActiveTab: (projectId: string, tabId: string) => void;
  updateTabLayout: (projectId: string, tabId: string, layout: SplitNode) => void;

  // Pane 状态
  updatePaneStatusByPty: (ptyId: number, status: PaneStatus, provider?: AiProvider) => void;

  // Notifications
  notifications: AiCompletionNotification[];
  pushNotification: (n: Omit<AiCompletionNotification, 'id' | 'timestamp'>) => void;
  dismissNotification: (id: string) => void;

  // 分组
  createGroup: (name: string, parentGroupId?: string) => void;
  removeGroup: (groupId: string) => void;
  renameGroup: (groupId: string, name: string) => void;
  toggleGroupCollapse: (groupId: string) => void;
  moveItem: (itemId: string, targetGroupId: string | null, index?: number) => void;

  // 搜索弹窗
  searchModalOpen: boolean;
  setSearchModalOpen: (open: boolean) => void;
}

export const useAppStore = create<AppStore>((set) => ({
  config: {
    projects: [],
    defaultShell: '',
    availableShells: [],
    uiFontSize: 13,
    terminalFontSize: 14,
    theme: 'auto',
    terminalFollowTheme: true,
    terminalDisableWebgl: false,
    aiCompletionPopup: true,
    aiCompletionTaskbarFlash: true,
    terminalFontPreset: 'system',
    terminalCustomFontFamily: '',
    sshImageBridges: [],
    codexPermissionMode: 'inherit',
  },
  setConfig: (config) => set({ config }),

  activeProjectId: null,
  projectSelectionRevision: 0,
  projectStates: new Map(),
  notifications: [],
  searchModalOpen: false,
  setSearchModalOpen: (open) => set({ searchModalOpen: open }),

  setActiveProject: (id) =>
    set((state) => {
      const newStates = new Map(state.projectStates);
      const ps = newStates.get(id);
      if (ps?.needsAttention) {
        newStates.set(id, { ...ps, needsAttention: false });
      }
      return { activeProjectId: id, projectSelectionRevision: state.projectSelectionRevision + 1, projectStates: newStates };
    }),

  addProject: (project) =>
    set((state) => {
      const config = ensureTree(state.config);
      const newTree = [...(config.projectTree ?? []), project.id];
      const newConfig = {
        ...config,
        projects: [...config.projects, project],
        projectTree: newTree,
      };
      const newStates = new Map(state.projectStates);
      newStates.set(project.id, { id: project.id, tabs: [], activeTabId: '', layoutHydrated: false });
      return {
        config: newConfig,
        projectStates: newStates,
        activeProjectId: state.activeProjectId ?? project.id,
      };
    }),

  removeProject: (id) =>
    set((state) => {
      expandedDirsMap.delete(id);
      const timer = saveExpandedTimers.get(id);
      if (timer) { clearTimeout(timer); saveExpandedTimers.delete(id); }

      const newTree = deepCloneTree(state.config.projectTree ?? []);
      removeProjectFromTree(newTree, id);
      const newConfig = {
        ...state.config,
        projects: state.config.projects.filter((p) => p.id !== id),
        projectTree: newTree,
      };
      const newStates = new Map(state.projectStates);
      newStates.delete(id);
      const newActive =
        state.activeProjectId === id
          ? newConfig.projects[0]?.id ?? null
          : state.activeProjectId;
      return {
        config: newConfig,
        projectStates: newStates,
        activeProjectId: newActive,
        notifications: state.notifications.filter((n) => n.projectId !== id),
      };
    }),

  renameProject: (id, name) =>
    set((state) => ({
      config: {
        ...state.config,
        projects: state.config.projects.map((p) =>
          p.id === id ? { ...p, name } : p
        ),
      },
    })),

  addTab: (projectId, tab) =>
    set((state) => {
      const newStates = new Map(state.projectStates);
      const ps = newStates.get(projectId);
      if (!ps) return state;
      newStates.set(projectId, {
        ...ps,
        tabs: [...ps.tabs, tab],
        activeTabId: tab.id,
        layoutHydrated: true,
      });
      return { projectStates: newStates };
    }),

  removeTab: (projectId, tabId) =>
    set((state) => {
      const newStates = new Map(state.projectStates);
      const ps = newStates.get(projectId);
      if (!ps) return state;
      const newTabs = ps.tabs.filter((t) => t.id !== tabId);
      const newActive =
        ps.activeTabId === tabId ? (newTabs[newTabs.length - 1]?.id ?? '') : ps.activeTabId;
      newStates.set(projectId, { ...ps, tabs: newTabs, activeTabId: newActive, layoutHydrated: true });
      return { projectStates: newStates };
    }),

  setActiveTab: (projectId, tabId) =>
    set((state) => {
      const newStates = new Map(state.projectStates);
      const ps = newStates.get(projectId);
      if (!ps) return state;
      newStates.set(projectId, { ...ps, activeTabId: tabId });
      return { projectStates: newStates };
    }),

  updateTabLayout: (projectId, tabId, layout) =>
    set((state) => {
      const newStates = new Map(state.projectStates);
      const ps = newStates.get(projectId);
      if (!ps) return state;
      newStates.set(projectId, {
        ...ps,
        tabs: ps.tabs.map((t) =>
          t.id === tabId ? { ...t, splitLayout: layout, status: getHighestStatus(layout) } : t
        ),
        layoutHydrated: true,
      });
      return { projectStates: newStates };
    }),

  updatePaneStatusByPty: (ptyId, status, provider) =>
    set((state) => {
      // 1. 找到 pane 所属项目并捕获 oldStatus
      let oldStatus: PaneStatus | null = null;
      let owningProjectId: string | null = null;
      for (const [pid, ps] of state.projectStates) {
        for (const tab of ps.tabs) {
          const found = findPaneByPty(tab.splitLayout, ptyId);
          if (found) {
            oldStatus = found.status;
            owningProjectId = pid;
            break;
          }
        }
        if (owningProjectId) break;
      }
      if (!owningProjectId || oldStatus === null) return state;

      // 2. 更新各项目 tabs 中匹配 ptyId 的 pane status
      const newStates = new Map(state.projectStates);
      let changed = false;
      for (const [pid, ps] of newStates) {
        let tabsChanged = false;
        const updatedTabs = ps.tabs.map((tab) => {
          const newLayout = updatePaneStatus(tab.splitLayout, ptyId, status, provider);
          if (newLayout === tab.splitLayout) return tab;
          tabsChanged = true;
          return { ...tab, splitLayout: newLayout, status: getHighestStatus(newLayout) };
        });
        if (tabsChanged) {
          newStates.set(pid, { ...ps, tabs: updatedTabs });
          changed = true;
        }
      }
      if (!changed) return state;

      // 3. 检测 AI 会话开始/恢复：idle 或 ai-complete → ai-thinking/ai-generating/ai-awaiting-input
      const isConversationStart =
        (status === 'ai-thinking' || status === 'ai-generating' || status === 'ai-awaiting-input') &&
        (oldStatus === 'idle' || oldStatus === 'ai-complete');

      let updatedConfig = state.config;
      if (isConversationStart) {
        const now = Date.now();
        const updatedProjects = state.config.projects.map((p) =>
          p.id === owningProjectId ? { ...p, lastConversationAt: now } : p
        );
        const projectMap = new Map(updatedProjects.map((p) => [p.id, p]));
        const sortedTree = sortTreeByConversation(state.config.projectTree ?? [], projectMap);
        updatedConfig = {
          ...state.config,
          projects: updatedProjects,
          projectTree: sortedTree,
        };
        // 异步持久化，不阻塞状态更新
        queueMicrotask(() => invoke('save_config', { config: useAppStore.getState().config }));
      }

      // 4. 检测 transition：active AI → ai-complete（AI 完成一轮）
      // ai-generating 或 ai-thinking → ai-complete 才视为"完成一轮"（处理 awaiting-input 不触发通知）
      const isCompletion = (oldStatus === 'ai-generating' || oldStatus === 'ai-thinking') && status === 'ai-complete';
      if (isCompletion) {
        // 3a. 任务栏闪烁 — 不区分激活项目（Tauri API 自带 focus 检测）
        if (state.config.aiCompletionTaskbarFlash) {
          queueMicrotask(() => {
            getCurrentWindow()
              .requestUserAttention(UserAttentionType.Informational)
              .catch(() => {});
          });
        }

        // 3b. Tag + Toast — 仅非激活项目
        if (owningProjectId !== state.activeProjectId) {
          const ps = newStates.get(owningProjectId);
          if (ps && !ps.needsAttention) {
            // 设置 needsAttention（防重：已为 true 时不重复）
            newStates.set(owningProjectId, { ...ps, needsAttention: true });

            // 推 toast（同项目当前没有未消失的 toast 才推）
            if (state.config.aiCompletionPopup) {
              const project = state.config.projects.find((p) => p.id === owningProjectId);
              const hasExisting = state.notifications.some(
                (n) => n.projectId === owningProjectId
              );
              if (project && !hasExisting) {
                const projectName = project.name;
                const targetPid = owningProjectId;
                queueMicrotask(() =>
                  useAppStore.getState().pushNotification({
                    projectId: targetPid,
                    projectName,
                  })
                );
              }
            }
          }
        }
      }

      return { projectStates: newStates, config: updatedConfig };
    }),

  pushNotification: (n) => {
    const id = genId();
    set((state) => ({
      notifications: [
        ...state.notifications,
        { ...n, id, timestamp: Date.now() },
      ],
    }));
    // 5s 自动消失：在 store 内部管理定时器，避免组件 useEffect 重置问题
    setTimeout(() => {
      useAppStore.getState().dismissNotification(id);
    }, 5000);
  },

  dismissNotification: (id) =>
    set((state) => ({
      notifications: state.notifications.filter((x) => x.id !== id),
    })),

  createGroup: (name, parentGroupId) =>
    set((state) => {
      const config = ensureTree(state.config);
      const group: ProjectGroup = { id: genId(), name, collapsed: false, children: [] };
      const newTree = deepCloneTree(config.projectTree ?? []);
      insertIntoTree(newTree, parentGroupId ?? null, group);
      return { config: { ...config, projectTree: newTree } };
    }),

  removeGroup: (groupId) =>
    set((state) => {
      const newTree = deepCloneTree(state.config.projectTree ?? []);
      removeGroupAndPromoteChildren(newTree, groupId);
      return { config: { ...state.config, projectTree: newTree } };
    }),

  renameGroup: (groupId, name) =>
    set((state) => {
      const newTree = deepCloneTree(state.config.projectTree ?? []);
      updateGroupInTree(newTree, groupId, (g) => ({ ...g, name }));
      return { config: { ...state.config, projectTree: newTree } };
    }),

  toggleGroupCollapse: (groupId) =>
    set((state) => {
      const newTree = deepCloneTree(state.config.projectTree ?? []);
      updateGroupInTree(newTree, groupId, (g) => ({ ...g, collapsed: !g.collapsed }));
      return { config: { ...state.config, projectTree: newTree } };
    }),

  moveItem: (itemId, targetGroupId, index) =>
    set((state) => {
      const config = ensureTree(state.config);
      const newTree = deepCloneTree(config.projectTree ?? []);
      const removed = removeFromTree(newTree, itemId);
      if (!removed) return state;
      insertIntoTree(newTree, targetGroupId, removed, index);
      return { config: { ...config, projectTree: newTree } };
    }),

}));

/** Apply backend-confirmed closures against the latest state, including hidden projects. */
export function removeClosedTerminals(ptyIds: number[]) {
  const removed = new Set(ptyIds);
  const changed: string[] = [];
  useAppStore.setState((state) => {
    const projectStates = new Map(state.projectStates);
    for (const [id, ps] of projectStates) {
      if (!ps.tabs.some((tab) => collectTerminalPanes(tab.splitLayout).some((pane) => removed.has(pane.ptyId)))) continue;
      const tabs = ps.tabs.flatMap((tab) => {
        const splitLayout = pruneTerminals(tab.splitLayout, removed);
        return splitLayout ? [{ ...tab, splitLayout, status: getHighestStatus(splitLayout) }] : [];
      });
      projectStates.set(id, { ...ps, tabs, layoutHydrated: true,
        activeTabId: tabs.some((tab) => tab.id === ps.activeTabId) ? ps.activeTabId : (tabs[0]?.id ?? '') });
      changed.push(id);
    }
    return { projectStates };
  });
  for (const id of changed) saveLayoutToConfig(id);
}
