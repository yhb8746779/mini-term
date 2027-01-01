import {invoke} from '@tauri-apps/api/core'
import {useAppStore,genId,persistConfig} from '../store'
import type {TerminalTab} from '../types'
import type {DesktopShare} from './desktopShare'

type Item={agent:'Codex'|'AGYR'|'Grok';sid:string;time:number;title:string;folder:string;cwd:string}
type Choice=Item & {project:string}
const launchers={
  Codex:'exec "$HOME/.local/bin/codex"',
  AGYR:'exec "$HOME/.local/bin/agy"',
  Grok:'exec /opt/homebrew/bin/grok',
}
const commands={
  Codex:'exec "$HOME/.local/bin/codex" resume "$1"',
  AGYR:'exec "$HOME/.local/bin/agy" --conversation "$1"',
  Grok:'exec /opt/homebrew/bin/grok --resume "$1"',
}
// Single-use tickets are scoped to one device lease and one previously listed project.
const tickets=new Map<string,string>()
const options=new Map<string,Choice>()
const projects=new Map<string,string>()
const opened=new Map<string,DesktopShare>()
let currentScope=false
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
  s.allowTravel(until,true)
}
let until=0
let launched=0
let timer:number|undefined
export const historyAvailable=()=>Date.now()<until
export function restoreInput(id:string,path:string,s:DesktopShare){
  return mirroring(id,path)&&automatic.has(s)&&s.shared&&s.allowTravel(until,true)
}
export function historyStatus(){
  if(!historyAvailable())return null
  const count=useAppStore.getState().config.projects.filter(p=>projects.get(p.id)===p.path).length
  return {currentScope,mirror,count,minutes:Math.ceil((until-Date.now())/60000)}
}
export function endHistory(){
  clearTimeout(timer)
  mirror=false
  for(const s of automatic)s.toggle(false)
  automatic.clear()
  until=0
  options.clear()
  tickets.clear()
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
  currentScope=currentOnly
  mirror=sync
  launched=0
  until=Date.now()+8*3600000
  timer=window.setTimeout(endHistory,8*3600000)
  return true
}

let saving=false
export async function importMobileProjects(){
  if(saving)return
  saving=true
  try{
    const entries=await invoke<[string,string,string][]>('remote_project_inbox')
    if(!entries.length)return
    for(const [key,name,path] of entries){
      const id='mobile-'+key
      const state=useAppStore.getState()
      const existing=state.config.projects.find(p=>p.id===id||p.path===path)
      if(existing&&(existing.id!==id||existing.path!==path))continue
      if(!existing)state.addProject({id,name,path,lastConversationAt:Date.now()})
      if(!currentScope&&historyAvailable())projects.set(id,path)
    }
    await persistConfig()
  }finally{saving=false}
}

export async function historyRequest(op:string,id:string,connected:()=>boolean,
  resolve:(pty:number,pane:string)=>Promise<DesktopShare|undefined>,provider="zsh"){
  const lease=until
  const active=()=>connected()&&historyAvailable()&&until===lease
  if(!active())return {error:'disabled'}
  const store=useAppStore.getState()
  const allowed=store.config.projects.filter(p=>projects.get(p.id)===p.path)
  if(op==='projects'){
    tickets.clear()
    return allowed.sort((a,b)=>(b.lastConversationAt||0)-(a.lastConversationAt||0)).map(p=>{
      const ticket=crypto.randomUUID()
      tickets.set(ticket,p.id)
      return {id:p.id,name:p.name,providers:["zsh",...Object.keys(launchers)],folder:p.path.split('/').filter(Boolean).pop(),ticket}
    })
  }
  const item=options.get(id)
  const create=op==='new-shell'
  const requested=create?tickets.get(id):op==='history'?id:item?.project
  const project=allowed.find(p=>p.id===requested)
  if(!project)return {error:'missing'}
  const projectId=project.id
  let ref:string, cwd:string, args:string[], customTitle:string|undefined
  if(create){
    if(provider!=='zsh'&&!Object.prototype.hasOwnProperty.call(launchers,provider))return {error:'invalid'}
    tickets.delete(id)
    ref='shell:'+id
    cwd=project.path
    args=['--login']
    if(provider!=='zsh'){
      customTitle=provider
      args=['-f','-c','export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; '+launchers[provider as keyof typeof launchers]]
    }
  }else{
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
    ref=item.agent+item.sid
    const previous=opened.get(ref)
    if(previous){
      const live=await resolve(previous.ptyId,previous.paneId)
      if(previous===live)return active()&&previous.shared?{id:previous.id}:{error:'paused'}
    }
    cwd=item.cwd
    customTitle=item.agent+' · '+item.title.slice(0,32)
    args=['-f','-c','export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; '+commands[item.agent],'remote',item.sid]
  }
  if(!active()||launched>=16)return {error:'limit'}
  launched++
  const ptyId=await invoke<number>('create_pty',{shell:'/bin/zsh',cwd,args})
  const state=useAppStore.getState()
  const ps=state.projectStates.get(projectId)
  if(!active()||!ps||!state.config.projects.some(p=>p.id===projectId&&p.path===project.path)){
    await invoke('kill_pty',{ptyId})
    return {error:'expired'}
  }
  const pane=genId()
  const tab:TerminalTab={id:genId(),status:'idle',customTitle,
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
