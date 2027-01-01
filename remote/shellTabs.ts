export type Live={
  id:string; pid:number; projectId?:string; project:string; directory:string; tab:string
  agent:string; pane?:string; split:number; shellIndex?:number; shellTitle?:string
  activity?:string; current?:boolean; sync?:boolean; writable:boolean
}
export const groupId=(p:Live)=>p.projectId||JSON.stringify([p.project,p.directory])
export function groupByProject(panes:Live[]){
  const groups=new Map<string,Live[]>()
  for(const p of panes){
    const key=groupId(p)
    if(!groups.has(key))groups.set(key,[])
    groups.get(key)!.push(p)
  }
  return groups
}
export function agentName(p:Pick<Live,'agent'|'pane'>){
  switch(p.agent?.toLowerCase()){
    case 'antigravity':case 'agy':case 'agyr':return 'AGYR'
    case 'codex':return 'Codex'
    case 'grok':return 'Grok'
    case 'shell':case '':case undefined:return p.pane||'Shell'
    default:return p.agent
  }
}
export function tabLabels(panes:Live[],aliases:Map<string,string>){
  const names=panes.map(p=>aliases.get(p.id)||p.shellTitle||agentName(p))
  return names.map((name,i)=>{
    if(names.indexOf(name)===names.lastIndexOf(name))return name
    const n=names.slice(0,i+1).filter(x=>x===name).length
    return name+' '+(n<=20?String.fromCodePoint(0x245f+n):n)
  })
}
export function swipeStep(x:number,y:number){
  return Math.abs(x)>=58&&Math.abs(x)>Math.abs(y)*1.7?(x<0?1:-1):0
}
export function activity(p:Live){
  switch(p.activity){
    case 'ai-thinking':case 'ai-generating':return ['running','正在运行']
    case 'ai-complete':return ['done','已完成']
    case 'ai-awaiting-input':return ['waiting','等待输入']
    case 'error':return ['error','异常']
    default:return ['idle',p.activity?'空闲':'已共享']
  }
}

export function shellTabs(trigger:HTMLButtonElement,pick:(id:string)=>void,
  rename:(id:string,title:string)=>Promise<void>){
  const bar=document.createElement('div')
  bar.className='shell-bar';bar.hidden=true
  trigger.after(bar)
  const strip=document.createElement('div')
  strip.className='shell-strip'
  strip.setAttribute('role','group');strip.setAttribute('aria-label','当前项目终端')
  const edit=document.createElement('button')
  edit.textContent='改名';edit.className='shell-edit'
  bar.append(strip,edit)
  const aliases=new Map<string,string>()
  const recent=new Map<string,string>()
  let peers:Live[]=[],chosen='',last=''
  const modal=document.createElement('dialog')
  modal.className='shell-rename'
  const title=document.createElement('b')
  const input=document.createElement('input')
  input.maxLength=48;input.placeholder='如 订单系统、管理后台';input.autocomplete='off'
  const note=document.createElement('small')
  const actions=document.createElement('div')
  const save=document.createElement('button'),cancel=document.createElement('button')
  cancel.textContent='取消';save.textContent='保存'
  actions.append(cancel,save);modal.append(title,input,note,actions);document.body.append(modal)
  cancel.onclick=()=>modal.close()
  edit.onclick=()=>{
    const p=peers.find(x=>x.id===chosen)
    if(!p)return
    const sync=!!(p.sync&&p.writable&&p.shellTitle!==undefined)
    title.textContent='重命名 · '+agentName(p)+' · PID '+p.pid
    input.value=aliases.get(p.id)??p.shellTitle??''
    note.textContent=sync?'同步修改 Mac 的 Shell 名称，留空恢复默认。':'仅本手机当前页面生效。双端改名需 0.2.68、同步及输入授权。'
    modal.showModal();input.select()
    save.onclick=async()=>{
      const name=input.value.trim()
      if(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name)){note.textContent='名称含不支持的字符';return}
      if(!peers.some(x=>x.id===p.id)){modal.close();return}
      save.disabled=true
      try{
        if(sync){await rename(p.id,name);aliases.delete(p.id)}
        else if(name)aliases.set(p.id,name)
        else aliases.delete(p.id)
        last='';modal.close()
      }catch{note.textContent='改名未确认，请检查同步与输入权限。'}
      finally{save.disabled=false}
    }
  }
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)save.click()}
  let start:{x:number;y:number;id:string;time:number}|undefined
  document.addEventListener('touchstart',e=>{
    start=undefined
    const target=e.target as Element
    if(e.touches.length!==1||!target.closest('section>b,.choose-chat'))return
    const t=e.touches[0]
    if(t.clientX<22||t.clientX>innerWidth-22)return
    start={x:t.clientX,y:t.clientY,id:chosen,time:e.timeStamp}
  },{passive:true})
  document.addEventListener('touchcancel',()=>{start=undefined})
  document.addEventListener('touchend',e=>{
    const from=start;start=undefined
    if(!from||from.id!==chosen||e.timeStamp-from.time>400||e.touches.length||window.getSelection()?.isCollapsed===false)return
    const t=e.changedTouches[0]
    const step=swipeStep(t.clientX-from.x,t.clientY-from.y)
    if(!step)return
    if(e.cancelable)e.preventDefault()
    const i=peers.findIndex(p=>p.id===chosen)
    if(i>=0&&peers[i+step])pick(peers[i+step].id)
  },{passive:false})
  function update(all:Live[],id:string){
    const current=all.find(p=>p.id===id)
    bar.hidden=!current
    if(!current){chosen='';last='';peers=[];strip.replaceChildren();return}
    const group=groupId(current)
    peers=all.filter(p=>groupId(p)===group)
    recent.set(group,id)
    const labels=tabLabels(peers,aliases)
    const stamp=JSON.stringify(peers.map((p,i)=>[p.id,labels[i],p.activity,p.current,p.pid]))
    const moved=chosen!==id
    if(last===stamp&&!moved)return
    chosen=id;last=stamp
    const nodes=peers.map((p,i)=>{
      const b=document.createElement('button')
      b.type='button'
      b.setAttribute('aria-pressed',String(p.id===chosen))
      const [state,label]=activity(p)
      b.dataset.state=state
      b.title=labels[i]+' · '+label+' · PID '+p.pid
      b.setAttribute('aria-label',b.title)
      const dot=document.createElement('i')
      const text=document.createElement('span');text.textContent=labels[i]
      b.append(dot,text)
      b.onclick=()=>pick(p.id)
      return b
    })
    const left=strip.scrollLeft
    strip.replaceChildren(...nodes)
    strip.scrollLeft=left
    const btn=nodes[peers.indexOf(current)]
    if(moved&&btn){
      const distance=btn.getBoundingClientRect().left-strip.getBoundingClientRect().left
      if(distance<0||distance+btn.offsetWidth>strip.clientWidth)
        strip.scrollLeft+=distance-(strip.clientWidth-btn.offsetWidth)/2
    }
  }
  return {update,recent,aliases,clear(){bar.hidden=true;strip.replaceChildren();modal.close();aliases.clear();recent.clear()}}
}

// Same-tab navigation only. Never write frames, grants or pairing material to the board.
export function boardShortcuts(panes:Live[],aliases:Map<string,string>){
  const shortcuts:{mid:string;id:string;label:string}[]=[]
  for(const group of groupByProject(panes).values()){
    const labels=tabLabels(group,aliases)
    group.forEach((p,i)=>{
      if(p.projectId)shortcuts.push({mid:p.projectId,id:p.id,label:labels[i]})
    })
  }
  return shortcuts
}
