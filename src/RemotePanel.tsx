import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { SerializeAddon } from '@xterm/addon-serialize';
import QRCode from 'qrcode';
import { useAppStore } from './store';
import { collectTerminalPanes } from './utils/terminalCleanup';
import { attachRemoteTap, getCachedTerminal } from './utils/terminalCache';
import { remoteSessions } from './utils/remoteSessions';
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
      return [{id:session.id,pid,paneId:pane.id,ptyId:id,shared:session.shared,
        files:!!session.files,online:session.online,writable:!!session.grant}];
    });
    return remoteSessions(project,state,bindings);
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
  if (!['list','read','input','files'].includes(q?.op)) return {error:'denied'};
  if (token !== generation || status !== 'connected') return {error:'offline'};
  try {
    const list = await refresh();
    if (token !== generation || status !== 'connected') return {error:'offline'};
    if (q.op === 'list') return list.filter(p=>p.shared);
    const row = list.find(p=>p.id===q.id);
    if (!row) return {error:'expired'};
    const target=sessions.get(row.ptyId)
    if(!target||target.id!==q.id||!target.shared)return {error:'expired'}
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
  const [open,setOpen] = useState(false);
  const [list,setList] = useState<ReturnType<typeof rows>>([]);
  const [travelConfirm,confirmTravel]=useState('')
  const [qr,setQr] = useState('');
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

  async function start() {
    stop();
    confirmTravel('');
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

  return <aside style={{position:'fixed',right:12,bottom:12,zIndex:5000,color:'#e4edf7',
    background:'#162331',borderRadius:10,padding:10,fontSize:13,maxHeight:'85vh',overflow:'auto'}}>
    <button onClick={()=>setOpen(!open)}>手机共享 · {labels[status] ?? status} {open?'▾':'▴'}</button>
    {open && <div style={{width:350,display:'grid',gap:10,paddingTop:10}}>
      {status==='closed' ? <button onClick={start}>开启配对</button> :
        <button onClick={()=>{stop();update();}}>关闭连接并撤销全部共享</button>}
      {link && status==='waiting' && <>
        {qr && <img src={qr} alt="手机配对二维码"/>}
        <button onClick={()=>void writeText(link!.url).then(()=>setNote('链接已复制'),()=>setNote('复制失败'))}>复制配对链接</button>
      </>}
      {note && <small>{note}</small>}
      <small>开启共享将公开当前屏幕和最近 300 行。授权后手机可直接操作终端，请先确认输入行已清空。</small>
      {!list.length && <p>暂无已打开的终端</p>}
      {list.map(row=>{
        const s = sessions.get(row.ptyId);
        if (!s || s.id!==row.id) return null;
        return <div key={s.id} style={{borderTop:'1px solid #415366',paddingTop:8}}>
          <div>{row.project} / {row.directory} · {row.tab} · 分屏 {row.split} · {row.pane}</div>
          <small>{row.agent} · PID {row.pid} · {s.online?'手机查看中':s.shared?'只读共享':'未共享'}</small>
          <div style={{display:'flex',flexWrap:'wrap',gap:12,marginTop:6}}>
            <button disabled={status==='closed'} onClick={()=>{s.toggle(!s.shared);update();}}>
              {s.shared?'暂停共享':'开启共享'}</button>
            {s.shared && <button disabled={!s.online && !s.travel} onClick={()=>{
              if (s.grant || s.travel) s.revoke();
              else if (!s.allow()) setNote('本机输入中，请稍后再授权');
              update();
            }}>{s.travel?'撤销外出授权':s.grant?'撤销输入':'授权输入 60 秒'}</button>}
            {s.shared && <button onClick={async()=>{
              if(s.files){s.files='';update();return}
              const token=generation
              try{
                const result=await invoke<{identity:string}>('remote_directory',{projectId:row.projectId,folder:'',identity:'',start:0})
                if(s.shared&&token===generation)s.files=result.identity
              }catch{setNote('无法读取该项目目录')}
              update()
            }}>{s.files?'停止文件选择':'允许选择项目文件'}</button>}
            {s.shared && status==='connected' && !s.travel && <button onClick={()=>confirmTravel(s.id)}>外出授权 4 小时</button>}
            {s.shared && status==='connected' && travelConfirm===s.id && <div>
              <p>手机能以当前 Mac 用户身份操作此终端。仅在确认手机由你持有且输入行已清空时授权。同一页面断线可恢复，本地输入或暂停共享立即取消。</p>
              <button onClick={()=>{if(!s.allowTravel())setNote('本机输入中，请稍后重试');confirmTravel('')}}>确认允许 4 小时</button>
              <button onClick={()=>confirmTravel('')}>取消</button>
            </div>}
          </div>
        </div>;
      })}
    </div>}
  </aside>;
}
