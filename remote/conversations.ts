type Live={current?:boolean;sync?:boolean;id:string;project:string;directory:string;tab:string;agent:string;split:number;pid:number;writable:boolean;pane?:string}
export function shellLabel(p:{pid:number;agent:string;pane?:string}){
  const provider=p.agent?.toLowerCase()
  const name=provider==='antigravity'?'AGYR':provider==='codex'?'Codex':provider==='grok'?'Grok':
    provider&&provider!=='shell'?p.agent:p.pane||'Shell'
  return name+' · PID '+p.pid
}
type Project={id:string;name:string;folder:string}
type History={id:string;title:string;folder:string;agent:string;time:number;short:string}
function add<K extends keyof HTMLElementTagNameMap>(parent:HTMLElement,tag:K,text=''){
  const el=document.createElement(tag);el.textContent=text;parent.append(el);return el
}
function match(query:string,...fields:string[]){
  const text=fields.join(' ').toLocaleLowerCase()
  return query.trim().toLocaleLowerCase().split(/\s+/).every(word=>text.includes(word))
}
export function conversations(trigger:HTMLButtonElement,rpc:<T>(op:string,id?:string)=>Promise<T>,pick:(id:string,resumed?:boolean)=>void){
  const modal=add(document.body,'dialog');modal.className='conversations'
  const head=add(modal,'div')
  const back=add(head,'button','‹ 项目')
  const title=add(head,'b','项目和对话')
  const close=add(head,'button','关闭')
  const tabs=add(modal,'div');tabs.className='switcher'
  const active=add(tabs,'button','正在共享')
  const browse=add(tabs,'button','恢复历史')
  const search=add(modal,'input');search.type='search';search.placeholder='搜索项目名、文件夹、对话标题'
  const filters=add(modal,'div');filters.className='filters'
  const note=add(modal,'small')
  const list=add(modal,'div');list.className='conversation-list'
  let live:Live[]=[],chosen='',mode='live',provider='全部',version=0,pending=false
  let projects:Project[]=[],history:History[]=[],project:Project|undefined
  let initial=''
  try{initial=sessionStorage.getItem('mini-open-history')||'';sessionStorage.removeItem('mini-open-history')}catch{}
  const select=(id:string,resumed=false)=>{modal.close();pick(id,resumed)}
  function row(label:string,sub:string,selected=false){
    const b=add(list,'button')
    if(selected)b.setAttribute('aria-current','true')
    add(b,'strong',label);add(b,'small',sub)
    return b
  }
  function draw(){
    list.replaceChildren()
    filters.replaceChildren()
    note.textContent=''
    if(mode==='history'){
      for(const agent of ['全部','AGYR','Codex','Grok']){
        const b=add(filters,'button',agent)
        b.setAttribute('aria-pressed',String(provider===agent))
        b.onclick=()=>{provider=agent;draw()}
      }
      for(const h of history){
        if(provider!=='全部'&&provider!==h.agent||!match(search.value,h.agent,h.title,h.folder,h.short))continue
        const when=new Date(h.time*1000).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
        const b=row(h.title,[h.agent,when,h.folder==='.'?'根目录':h.folder,h.short].join(' · '))
        b.onclick=async()=>{
          if(pending||!confirm('在 Mac 恢复并自动共享这条对话？\n'+project?.name+' · '+h.agent+'\n'+h.title))return
          pending=true
          note.textContent='正在 Mac 上打开，请稍候…'
          try{
            const r=await rpc<{id:string}>('resume',h.id)
            if(modal.open)select(r.id,true)
          }catch(e){
            note.textContent=String(e).includes('paused')?'此终端已在 Mac 暂停共享。':'未确认恢复，请先查看正在共享的对话，避免重复打开。'
          }finally{pending=false}
        }
      }
    }else if(mode==='projects'){
      for(const p of projects){
        if(!match(search.value,p.name,p.folder))continue
        row(p.name,p.folder+'   ›').onclick=()=>void showHistory(p)
      }
    }else{
      if(live.length&&!live.some(p=>p.sync))note.textContent='仅列出已共享的终端。要跟随 Mac 切换，请在「手机共享」勾选双端同步并确认项目范围。'
      for(const p of [...live].sort((a,b)=>Number(b.id===chosen)-Number(a.id===chosen))){
        if(!match(search.value,p.project,p.directory,p.agent,p.tab,p.pane||'',shellLabel(p)))continue
        const b=row((p.current?'Mac 当前 · ':'')+shellLabel(p)+' · '+p.project,
          [p.tab,p.pane,p.directory,'分屏 '+p.split,p.writable?'可输入':'只读'].filter(Boolean).join(' · '),p.id===chosen)
        b.onclick=()=>select(p.id)
      }
    }
    if(!list.children.length)note.textContent=search.value?'没有匹配结果':mode==='live'?'暂无共享终端，可点「恢复历史」。':'暂无可用记录'
    list.scrollTop=0
  }
  function enter(next:string){
    mode=next;search.value='';provider='全部'
    active.setAttribute('aria-pressed',String(mode==='live'))
    browse.setAttribute('aria-pressed',String(mode!=='live'))
    back.hidden=mode!=='history'
    title.textContent=mode==='history'?project!.name:'项目和对话'
    filters.replaceChildren();list.replaceChildren()
    note.textContent='正在读取…'
    return ++version
  }
  async function showHistory(p:Project){
    project=p;history=[]
    const n=enter('history')
    try{
      const data=await rpc<History[]>('history',p.id)
      if(n===version){history=data;draw()}
    }catch{if(n===version)note.textContent='无法读取历史，请检查移动盘、Mac 版本和外出授权。'}
  }
  async function showProjects(folder=''){
    projects=[]
    const n=enter('projects')
    try{
      const data=await rpc<Project[]>('projects')
      if(n!==version)return
      projects=data
      const exact=projects.filter(p=>p.folder===folder)
      if(folder&&exact.length===1)return void showHistory(exact[0])
      search.value=folder;draw()
      if(folder&&!exact.length)note.textContent='未找到已授权的同名目录，可清空搜索查看其他项目。'
    }catch{if(n===version)note.textContent='请在 Mac 版 0.2.67 或更高版本的「手机共享」里开启「外出恢复」。'}
  }
  back.onclick=browse.onclick=()=>{if(!pending)void showProjects()}
  active.onclick=()=>{if(!pending){enter('live');draw()}}
  search.oninput=draw
  close.onclick=()=>modal.close()
  modal.onclose=()=>{version++;list.replaceChildren();history=[];projects=[];search.value=''}
  trigger.onclick=()=>{modal.showModal();enter('live');draw()}
  return (items:Live[],id:string)=>{
    const changed=JSON.stringify(live)!==JSON.stringify(items)
    live=items;chosen=id
    const p=items.find(p=>p.id===id)
    trigger.textContent=p?shellLabel(p)+' · '+p.project+'　⌄':'选择项目或恢复历史对话　⌄'
    active.textContent='正在共享 ('+items.length+')'
    if(initial){
      const folder=initial;initial='';modal.showModal();void showProjects(folder)
    }else if(changed&&modal.open&&mode==='live')draw()
  }
}
