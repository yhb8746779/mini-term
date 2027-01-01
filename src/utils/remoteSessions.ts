import type { ProjectConfig, ProjectState, SplitNode } from '../types';

// Bind at PTY creation. A recycled numeric ID must never inherit an old layout binding.
export interface LiveBinding {
  id: string;
  ptyId: number;
  paneId: string;
  pid: number;
}

export function remoteSessions<T extends LiveBinding>(
  project: ProjectConfig, state: ProjectState, live: T[],
) {
  const byPane = new Map(live.map(item => [item.paneId, item]));
  if (project.id !== state.id) return [];
  return state.tabs.flatMap((tab, index) => {
    const leaves: Extract<SplitNode, {type: 'leaf'}>[] = [];
    function visit(node: SplitNode) {
      if (node.type === 'leaf') leaves.push(node);
      else node.children.forEach(visit);
    }
    visit(tab.splitLayout);
    return leaves.flatMap((leaf, split) => leaf.panes.flatMap((pane, position) => {
      const item = byPane.get(pane.id);
      if (!item || item.ptyId !== pane.ptyId) return [];
      return [{
        ...item, projectId: project.id, project: project.name,
        directory: project.path.split(/[\\/]/).filter(Boolean).pop() ?? '',
        tabId: tab.id, tab: tab.customTitle || String(index + 1),
        split: split + 1, pane: pane.customTitle || pane.shellName,
        shellIndex: position + 1, shellTitle: pane.customTitle || '', activity: pane.status,
        agent: pane.aiProvider || 'shell',
      }];
    }));
  });
}

export function renameSharedPane(node:SplitNode, paneId:string, ptyId:number, title:string):SplitNode {
  if(node.type==='leaf')return {...node, panes:node.panes.map(p=>
    p.id===paneId&&p.ptyId===ptyId ? {...p,customTitle:title.trim()||undefined}:p)}
  return {...node,children:node.children.map(c=>renameSharedPane(c,paneId,ptyId,title))}
}
