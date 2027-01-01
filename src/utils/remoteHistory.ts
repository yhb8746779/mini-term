import {invoke} from '@tauri-apps/api/core'
import {useAppStore,genId} from '../store'
import type {TerminalTab} from '../types'
import type {DesktopShare} from './desktopShare'

type Item={agent:'Codex'|'AGYR'|'Grok';sid:string;time:number;title:string;folder:string;cwd:string}
type Choice=Item & {project:string}
const commands={
  Codex:'exec "$HOME/.local/bin/codex" resume "$1"',
  AGYR:'exec "$HOME/.local/bin/agy" --conversation "$1"',
  Grok:'exec /opt/homebrew/bin/grok --resume "$1"',
}
const options=new Map<string,Choice>()
const projects=new Map<string,string>()
const opened=new Map<string,DesktopShare>()
let mirror=false
const automatic=new Set<DesktopShare>()
export function mirroring(id:string,path:string){
  return mirror&&historyAvailable()&&projects.get(id)===path
}
export function syncLive(id:string,path:string,s:DesktopShare){
  if(!mirroring(id,path)){
    if(automatic.delete(s))s.toggle(false)
    return
  }
  if(automatic.has(s))return
  automatic.add(s)
  if(!s.shared)s.toggle(true)
  s.allowTravel(until)
}
let until=0
let launched=0
let timer:number|undefined
export const historyAvailable=()=>Date.now()<until
export function endHistory(){
  clearTimeout(timer)
  mirror=false
  for(const s of automatic)s.toggle(false)
  automatic.clear()
  until=0
  options.clear()
  projects.clear()
  for(const s of opened.values())s.toggle(false)
  opened.clear()
}
export function permitHistory(currentOnly:boolean,sync=false){
  endHistory()
  const {config,activeProjectId}=useAppStore.getState()
  for(const p of config.projects){
    if(!currentOnly||p.id===activeProjectId)projects.set(p.id,p.path)
  }
  if(!projects.size)return false
  mirror=sync
  launched=0
  until=Date.now()+4*3600000
  timer=window.setTimeout(endHistory,4*3600000)
  return true
}

export async function historyRequest(op:string,id:string,connected:()=>boolean,
  resolve:(pty:number,pane:string)=>Promise<DesktopShare|undefined>){
  const lease=until
  const active=()=>connected()&&historyAvailable()&&until===lease
  if(!active())return {error:'disabled'}
  const store=useAppStore.getState()
  const allowed=store.config.projects.filter(p=>projects.get(p.id)===p.path)
  if(op==='projects')return allowed.sort((a,b)=>(b.lastConversationAt||0)-(a.lastConversationAt||0))
    .map(p=>({id:p.id,name:p.name,folder:p.path.split('/').filter(Boolean).pop()}))
  const item=options.get(id)
  const project=allowed.find(p=>p.id===(op==='history'?id:item?.project))
  if(!project)return {error:'missing'}
  const projectId=project.id
  const rows=await invoke<Item[]>('remote_history',{projectId})
  if(!active()||!useAppStore.getState().config.projects.some(p=>p.id===projectId&&p.path===project.path))return {error:'expired'}
  if(op==='history'){
    options.clear()
    return rows.map(row=>{
      const token=crypto.randomUUID()
      options.set(token,{...row,project:projectId})
      return {id:token,agent:row.agent,title:row.title,time:row.time,folder:row.folder,short:row.sid.slice(-8)}
    })
  }
  if(op!=='resume'||!item||!Object.prototype.hasOwnProperty.call(commands,item.agent)||
    !/^[0-9a-f-]{36}$/i.test(item.sid)||!rows.some(r=>r.agent===item.agent&&r.sid===item.sid&&r.cwd===item.cwd))return {error:'expired'}
  const ref=item.agent+item.sid
  const previous=opened.get(ref)
  if(previous){
    const live=await resolve(previous.ptyId,previous.paneId)
    if(previous===live)return active()&&previous.shared?{id:previous.id}:{error:'paused'}
  }
  if(!active()||launched>=16)return {error:'limit'}
  launched++
  // The command is constant. The only argument is a UUID re-read from local metadata.
  const ptyId=await invoke<number>('create_pty',{shell:'/bin/zsh',cwd:item.cwd,
    args:['-f','-c','export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; '+commands[item.agent],'remote',item.sid]})
  const state=useAppStore.getState()
  const ps=state.projectStates.get(projectId)
  if(!active()||!ps||!state.config.projects.some(p=>p.id===projectId&&p.path===project.path)){
    await invoke('kill_pty',{ptyId})
    return {error:'expired'}
  }
  const pane=genId()
  const tab:TerminalTab={id:genId(),status:'idle',customTitle:item.agent+' · '+item.title.slice(0,32),
    splitLayout:{type:'leaf',activePaneId:pane,panes:[{id:pane,shellName:'zsh',status:'idle',ptyId}]}}
  const states=new Map(state.projectStates)
  states.set(projectId,{...ps,tabs:[...ps.tabs,tab],activeTabId:ps.activeTabId||tab.id})
  useAppStore.setState({projectStates:states})
  for(let n=0;n<30&&active();n++){
    await new Promise(done=>setTimeout(done,60))
    const s=await resolve(ptyId,pane)
    if(!s)continue
    if(!active())break
    opened.set(ref,s)
    if(!automatic.has(s)){s.toggle(true);s.allowTravel(until)}
    return {id:s.id}
  }
  return {error:'notready'}
}
