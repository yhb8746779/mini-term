import type {SplitNode} from './types';
import {importMobileProjects,restoreInput,syncLive,mirroring,endHistory,permitHistory,historyStatus,historyRequest} from './utils/remoteHistory';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { SerializeAddon } from '@xterm/addon-serialize';
import QRCode from 'qrcode';
import { useAppStore, saveLayoutToConfig } from './store';
import { collectTerminalPanes } from './utils/terminalCleanup';
import { attachRemoteTap, getCachedTerminal } from './utils/terminalCache';
import { remoteSessions, renameSharedPane } from './utils/remoteSessions';
import { DesktopShare } from './utils/desktopShare';

type Link = {url:string; close():void};
type Transport = {startRemote(handler:(q:any)=>Promise<any>, state:(s:string)=>void): Promise<Link>};
const transport = ():Promise<Transport> => import('../remote/desktop');
const sessions = new Map<number,DesktopShare>();
const serializers = new WeakMap<object,SerializeAddon>();
const exited = new Set<number>();
function drop(id:number) {
  sessions.get(id)?.toggle(false);
  sessions.delete(id);
}
const send = attachRemoteTap({
  local: id => sessions.get(id)?.local(),
  output: (id,data) => sessions.get(id)?.output(data),
  resize: id => sessions.get(id)?.resize(),
  exit: drop,
});
void listen<{ptyId:number}>('pty-exit', ({payload}) => {
  exited.add(payload.ptyId);
  drop(payload.ptyId);
});

let lastPane=''
function activePanes(node:SplitNode):string[]{
  return node.type==='leaf'?[node.activePaneId]:node.children.flatMap(activePanes)
}
function selectPane(node:SplitNode,id:string):SplitNode{
  if(node.type==='leaf')return node.panes.some(p=>p.id===id)?{...node,activePaneId:id}:node
  return {...node,children:node.children.map(c=>selectPane(c,id))}
}
function rows(live:Map<number,number>) {
  const {config,projectStates} = useAppStore.getState();
  const seen = new Set<number>();
  const result = config.projects.flatMap(project => {
    const state = projectStates.get(project.id);
    if (!state) return [];
    const bindings = state.tabs.flatMap(tab => collectTerminalPanes(tab.splitLayout)).flatMap(pane => {
      const id = pane.ptyId;
      const pid = live.get(id);
      const term = getCachedTerminal(id)?.term;
      if (!pid || !term || exited.has(id)) return [];
      seen.add(id);
      let session = sessions.get(id);
      if (!session || session.pid !== pid || session.paneId !== pane.id) {
        drop(id);
        session = new DesktopShare(id,pid,pane.id,{
          get cols(){return term.cols;},
          get rows(){return term.rows;},
          snapshot(){
            let addon = serializers.get(term);
            if (!addon) {
              addon = new SerializeAddon();
              term.loadAddon(addon);
              serializers.set(term,addon);
            }
            return addon.serialize({scrollback:300});
          },
        },send);
        sessions.set(id,session);
      }
      syncLive(project.id,project.path,session)
      return [{id:session.id,pid,paneId:pane.id,ptyId:id,shared:session.shared,
        files:!!session.files,online:session.online,writable:!!session.grant}];
    });
    const panes=remoteSessions(project,state,bindings)
    const sync=mirroring(project.id,project.path)
    const tab=state.tabs.find(t=>t.id===state.activeTabId)
    const ids=tab&&sync&&project.id===useAppStore.getState().activeProjectId?activePanes(tab.splitLayout):[]
    const visible=panes.filter(p=>ids.includes(p.paneId))
    const focus=visible.find(p=>getCachedTerminal(p.ptyId)?.term.element?.contains(document.activeElement))
      ??visible.find(p=>p.paneId===lastPane)??visible[0]
    if(focus)lastPane=focus.paneId
    return panes.map(p=>({...p,sync,current:p===focus}));
  });
  for (const id of sessions.keys()) if (!seen.has(id)) drop(id);
  return result;
}

async function refresh() {
  return rows(new Map(await invoke<[number,number][]>('remote_live_ptys')));
}

let generation = 0;
let status = 'closed';
let link: Link | undefined;
function change(state:string) {
  status = state;
  if(state==='closed')endHistory();
  if (state !== 'connected') for (const session of sessions.values()) {
    if (state === 'closed') session.toggle(false);
    else session.disconnect();
  }
}
function stop() {
  ++generation;
  change('closed');
  const old = link;
  link = undefined;
  old?.close();
}
window.addEventListener('pagehide',stop);

async function handle(q:any, token:number) {
  if (!['list','read','input','files','projects','history','resume','new-shell','focus','rename'].includes(q?.op)) return {error:'denied'};
  if (token !== generation || status !== 'connected') return {error:'offline'};
  try {
    if(['projects','history','resume','new-shell'].includes(q.op)){
      return await historyRequest(q.op,q.id,()=>token===generation&&status==='connected',async (pty,pane)=>{
        await refresh()
        const s=sessions.get(pty)
        return s?.paneId===pane?s:undefined
      },q.provider)
    }
    const list = await refresh();
    if (token !== generation || status !== 'connected') return {error:'offline'};
    if (q.op === 'list') return list.filter(p=>p.shared);
    const row = list.find(p=>p.id===q.id);
    if (!row) return {error:'expired'};
    const target=sessions.get(row.ptyId)
    if(!target||target.id!==q.id||!target.shared)return {error:'expired'}
    if(q.op==='rename'){
      if(!row.sync||!target.grant||target.grant!==q.grant)return {error:'readonly'}
      const state=useAppStore.getState()
      const ps=state.projectStates.get(row.projectId)
      const tab=ps?.tabs.find(t=>t.id===row.tabId)
      if(!ps||!tab)return {error:'expired'}
      const layout=renameSharedPane(tab.splitLayout,row.paneId,row.ptyId,q.title)
      if(ps.layoutHydrated||!state.config.projects.find(p=>p.id===row.projectId)?.savedLayout?.tabs.length){
        state.updateTabLayout(row.projectId,row.tabId,layout)
        saveLayoutToConfig(row.projectId)
      }else{
        const states=new Map(state.projectStates)
        states.set(row.projectId,{...ps,tabs:ps.tabs.map(t=>t===tab?{...t,splitLayout:layout}:t)})
        useAppStore.setState({projectStates:states})
      }
      return {ok:true}
    }
    if(q.op==='focus'){
      if(!row.sync)return {error:'disabled'}
      const state=useAppStore.getState()
      const tab=state.projectStates.get(row.projectId)?.tabs.find(t=>t.id===row.tabId)
      if(!tab)return {error:'expired'}
      lastPane=row.paneId
      if(!activePanes(tab.splitLayout).includes(row.paneId))
        state.updateTabLayout(row.projectId,row.tabId,selectPane(tab.splitLayout,row.paneId))
      state.setActiveTab(row.projectId,row.tabId)
      if(state.activeProjectId!==row.projectId)state.setActiveProject(row.projectId)
      const term=getCachedTerminal(row.ptyId)?.term
      if(term?.element?.offsetWidth)term.focus()
      return {ok:true}
    }
    if(q.op==='files'){
      const identity=target.files
      if(!identity)return {error:'denied'}
      const project=useAppStore.getState().config.projects.find(p=>p.id===row.projectId)
      if(!project)return {error:'expired'}
      const result=await invoke<{entries:[string,boolean][];more:boolean}>('remote_directory',{
        projectId:row.projectId,folder:q.folder,identity,start:q.start})
      if(token!==generation||status!=='connected'||!target.shared||identity!==target.files)return {error:'expired'}
      return {root:project.path,entries:result.entries,more:result.more}
    }
    return await target.handle(q);
  } catch {return {error:'io'};}
}

const labels:Record<string,string> = {
  login:'需要登录，请关闭后重试',waiting:'等待配对',connected:'手机已连接',disconnected:'手机离线',closed:'已关闭',
};
export function RemotePanel() {
  useEffect(()=>{
    const run=()=>void importMobileProjects().catch(()=>console.warn('Mobile project registration deferred'))
    run()
    const timer=setInterval(run,5000)
    return ()=>clearInterval(timer)
  },[])
  const [open,setOpen] = useState(false);
  const [list,setList] = useState<ReturnType<typeof rows>>([]);
  const [travelConfirm,confirmTravel]=useState('')
  const [qr,setQr] = useState('');
  const access=historyStatus()
  const [scope,setScope]=useState('')
  const [note,setNote] = useState('');
  const [,render] = useState(0);
  const update = () => render(n=>n+1);
  useEffect(()=>{
    if (!open) return;
    let active = true;
    let timer:number;
    async function tick() {
      try {
        const next = await refresh();
        if (active) setList(next);
      } catch { stop(); setNote('无法读取活动终端'); }
      if (active) timer = window.setTimeout(tick,600);
    }
    void tick();
    return ()=>{active=false; window.clearTimeout(timer);};
  },[open]);

  const [pairAll,setPairAll]=useState(false)
  async function start(all=false) {
    setPairAll(all)
    let grantOnFirstConnection=all
    stop();
    confirmTravel('');
    setScope('');
    setQr('');
    setNote('');
    const token = generation;
    change('waiting');
    update();
    try {
      const {startRemote} = await transport();
      if (token !== generation) return;
      const next = await startRemote(q=>handle(q,token),s=>{
        if (generation !== token) return;
        if (s === 'closed') { ++generation; link = undefined; }
        change(s);
        if(s==='connected'&&grantOnFirstConnection){
          grantOnFirstConnection=false
          if(!permitHistory(false,true))setNote('未找到可同步的项目')
        }
        update();
      });
      if (generation !== token) return next.close();
      link = next;
      update();
      const image = await QRCode.toDataURL(next.url,{width:248,margin:3});
      if (generation === token) setQr(image);
    } catch {
      if (generation === token) {stop(); setNote('启动失败，请检查传输模块和配对链接');}
    }
  }

  const anchor = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if (!open) {confirmTravel('');setScope(''); return;}
    const outside=(e:PointerEvent)=>{if(!anchor.current?.contains(e.target as Node))setOpen(false)};
    const escape=(e:KeyboardEvent)=>{
      if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setOpen(false)}
    };
    document.addEventListener('pointerdown',outside,true);
    document.addEventListener('keydown',escape,true);
    return ()=>{
      document.removeEventListener('pointerdown',outside,true);
      document.removeEventListener('keydown',escape,true);
    };
  },[open]);

  return <div ref={anchor} className="remote-anchor">
    <button className="remote-trigger" aria-expanded={open} aria-controls="remote-controls"
      title={status==='closed'?'扫码即开启全部项目双端同步，手机可操作所有终端 8 小时':labels[status] ?? status} onClick={()=>{
        if(!open&&status==='closed')void start(true)
        setOpen(!open)
      }}>
      <svg width="12" height="14" viewBox="0 0 12 16" fill="none" stroke="currentColor" aria-hidden="true">
        <rect x="1.5" y="1" width="9" height="14" rx="2"/><path d="M5 12.5h2"/>
      </svg>
      手机共享
      {status!=='closed' && <i className={status==='connected'?'live':''}/>}
    </button>
    {open && <div id="remote-controls" className="remote-controls" role="region" aria-label="手机共享">
      <div className="remote-heading"><strong>手机共享</strong><small>{labels[status] ?? status}</small>
        <button aria-label="收起共享面板" onClick={()=>setOpen(false)}>×</button></div>
      {status==='closed' ? <div className="remote-access">
        <strong>扫码后同步全部项目 · 8 小时</strong>
        <small>首台配对手机可查看历史、操作全部已有和新开的 Shell，并以你的 Mac 账号执行命令。请只用自己的手机扫码，不要分享二维码。</small>
        <button className="remote-all" onClick={()=>void start(true)}>开启配对并授权全部项目 8 小时</button>
        <button onClick={()=>void start()}>仅配对，稍后选择权限</button>
      </div> :
        <button onClick={()=>{stop();update();}}>关闭连接并撤销全部共享</button>}
      {link && status==='waiting' && <>
        {pairAll && <>
          <strong>扫码即开启全部项目双端同步 · 8 小时（含看板新建项目）</strong>
          <small>首台配对手机可查看历史、新建和操作所有终端，以你的 Mac 账号执行命令。仅限本人扫码，请勿转发。</small>
        </>}
        {qr && <img src={qr} alt="手机配对二维码"/>}
        {pairAll && <button onClick={()=>void start(false)}>改为仅配对，手动选择权限</button>}
        {!pairAll && <button onClick={()=>void writeText(link!.url).then(()=>setNote('链接已复制'),()=>setNote('复制失败'))}>复制配对链接</button>}
      </>}
      {(access||status==='connected'||(status!=='closed'&&!pairAll)) && <div className="remote-access">
        {access && <>
          <strong>{access.currentScope?'所选项目':'全部项目'} · {access.mirror?'双端同步已开启':'已允许新建和恢复'} · 剩余 {Math.floor(access.minutes/60)} 小时 {access.minutes%60} 分钟</strong>
          <div>已授权 {access.count} 个项目 · 正在共享 {list.filter(p=>p.shared).length} 个终端</div>
          <small>同步期间 Mac 输入暂停手机写入，停手 1.2 秒后自动恢复。同一手机重连有效。退出 Mini-Term 后需重新配对授权。</small>
          <button onClick={()=>{endHistory();setScope('');update()}}>撤销项目授权并停止自动共享</button>
        </>}
        {!access && status!=='connected' && status!=='closed' && !pairAll && <span>请先在手机打开远程端并保持连接，再开启全部项目同步。</span>}
        {status==='connected' && (!access||access.currentScope||!access.mirror) && <>
          <strong>外出使用 · 手机和 Mac 双端同步</strong>
          <small>这台手机可查看已有终端和历史标题、新建 zsh、恢复对话，并以你的 Mac 账号执行命令。请确认手机由你持有。</small>
          <button className="remote-all" onClick={()=>setScope('all')}>同步全部项目（含未打开项目）</button>
          {!access && <div style={{display:'flex',gap:6}}>
            <button onClick={()=>setScope('current')}>仅同步当前项目</button>
            <button onClick={()=>setScope('launch')}>全部项目仅新建和恢复</button>
          </div>}
          {scope && <div>
            <p>{scope==='current'?'仅当前项目':'全部已登记项目'} · {scope==='launch'?'不会自动共享已有终端':'自动共享已有和新开的终端，允许手机输入，两端跟随切换'}。{access?'将替换原授权。':''}</p>
            <button className="remote-all" onClick={()=>{
              if(status!=='connected'){setNote('手机已离线，请重连后再确认');return}
              setNote(permitHistory(scope==='current',scope!=='launch')?'':'未找到项目，请先在 Mac 选择项目')
              setScope('');update()
            }}>确认{scope==='all'?'同步全部项目':scope==='current'?'同步当前项目':'新建和恢复'} 8 小时</button>
            <button onClick={()=>setScope('')}>取消</button>
          </div>}
        </>}
      </div>}
      <strong>单个终端 · 只影响下方对应的 Shell</strong>
      {note && <small>{note}</small>}
      <small>开启共享将公开当前屏幕和最近 300 行。授权后手机可直接操作终端，请先确认输入行已清空。</small>
      {!list.length && <p>暂无已打开的终端</p>}
      {list.map(row=>{
        const s = sessions.get(row.ptyId);
        if (!s || s.id!==row.id) return null;
        return <div key={s.id} style={{borderTop:'1px solid var(--border-strong)',paddingTop:8}}>
          <div>{row.project} / {row.directory} · {row.tab} · 分屏 {row.split} · {row.pane} #{row.shellIndex}</div>
          <small>{row.agent} · PID {row.pid} · {s.waitingForLocal?'本机输入中 · 即将恢复':s.online?(s.grant?'手机查看中 · 可输入':'手机查看中 · 只读'):s.travel?'外出可输入':s.shared?'只读共享':'未共享'}</small>
          <div style={{display:'flex',flexWrap:'wrap',gap:12,marginTop:6}}>
            <button disabled={status==='closed'} onClick={()=>{s.toggle(!s.shared);update();}}>
              {s.shared?'暂停共享':'开启共享'}</button>
            {s.shared && <button disabled={!s.online && !s.travel && !s.waitingForLocal} onClick={()=>{
              if (s.grant || s.travel || s.waitingForLocal) s.revoke();
              else if (!s.allow()) setNote('本机输入中，请稍后再授权');
              update();
            }}>{s.travel||s.waitingForLocal?'撤销外出授权':s.grant?'撤销输入':'授权输入 60 秒'}</button>}
            {s.shared && <button onClick={async()=>{
              if(s.files){s.files='';update();return}
              const token=generation
              try{
                const result=await invoke<{identity:string}>('remote_directory',{projectId:row.projectId,folder:'',identity:'',start:0})
                if(s.shared&&token===generation)s.files=result.identity
              }catch{setNote('无法读取该项目目录')}
              update()
            }}>{s.files?'停止文件选择':'允许选择项目文件'}</button>}
            {s.shared && status==='connected' && !s.travel && !s.waitingForLocal && row.sync && <button onClick={()=>{
              const p=useAppStore.getState().config.projects.find(p=>p.id===row.projectId)
              setNote(p&&restoreInput(p.id,p.path,s)?'已恢复输入，沿用原授权到期时间':'请停止本机输入，稍后再试')
              update()
            }}>恢复手机输入（至同步结束）</button>}
            {s.shared && status==='connected' && !s.travel && !row.sync && <button onClick={()=>confirmTravel(s.id)}>仅此终端 8 小时</button>}
            {s.shared && status==='connected' && travelConfirm===s.id && <div>
              <p>手机能以当前 Mac 用户身份操作此终端。仅在确认手机由你持有且输入行已清空时授权。同一浏览器重连可恢复，本地输入或暂停共享立即取消。</p>
              <button onClick={()=>{if(!s.allowTravel())setNote('本机输入中，请稍后重试');confirmTravel('')}}>确认仅此终端 8 小时</button>
              <button onClick={()=>confirmTravel('')}>取消</button>
            </div>}
          </div>
        </div>;
      })}
    </div>}
  </div>;
}
