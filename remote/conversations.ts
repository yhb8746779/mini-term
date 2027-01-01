import {agentName,groupByProject,groupId,tabLabels,type Live} from './shellTabs'
export function shellLabel(p:Pick<Live,'agent'|'pane'|'pid'>){
  return agentName(p)+' · PID '+p.pid
}
type Project={providers?:string[];ticket?:string;id:string;name:string;folder:string}
type History={id:string;title:string;folder:string;agent:string;time:number;short:string}
function add<K extends keyof HTMLElementTagNameMap>(parent:HTMLElement,tag:K,text=''){
  const el=document.createElement(tag);el.textContent=text;parent.append(el);return el
}
function match(query:string,...fields:string[]){
  const text=fields.join(' ').toLocaleLowerCase()
  return query.trim().toLocaleLowerCase().split(/\s+/).every(word=>text.includes(word))
}
export function conversations(trigger:HTMLButtonElement,rpc:<T>(op:string,id?:string,extra?:object)=>Promise<T>,pick:(id:string,resumed?:boolean)=>void,recent:Map<string,string>,aliases:Map<string,string>){
  const modal=add(document.body,'dialog');modal.className='conversations'
  const head=add(modal,'div')
  const back=add(head,'button','‹ 项目')
  const title=add(head,'b','项目和对话')
  const close=add(head,'button','关闭')
  const tabs=add(modal,'div');tabs.className='switcher'
  const active=add(tabs,'button','正在共享')
  const browse=add(tabs,'button','恢复历史')
  const create=add(tabs,'button','新建 Shell')
  const shortcut=add(document.body,'button','＋')
  shortcut.className='shell-add'
  shortcut.title='新建 Shell';shortcut.setAttribute('aria-label','新建 Shell')
  trigger.after(shortcut)
  const search=add(modal,'input');search.type='search';search.placeholder='搜索项目名、文件夹、对话标题'
  const filters=add(modal,'div');filters.className='filters'
  const note=add(modal,'small')
  const list=add(modal,'div');list.className='conversation-list'
  let live:Live[]=[],chosen='',mode='live',provider='全部',version=0,pending=false
  let projects:Project[]=[],history:History[]=[],project:Project|undefined
  let initial='',providerChoice='zsh'
  type Target={mid:string;folder:string;agent?:string;last?:string;pane?:string}
  let target:Target|undefined
  try{
    const saved=sessionStorage.getItem('mini-project-target')
    if(saved){
      sessionStorage.removeItem('mini-project-target')
      const t=JSON.parse(saved)
      if(t?.mid&&typeof t.mid==='string'&&Date.now()-t.time<300000)target=t
    }
  }catch{}
  let catalogNotice=''
  function countProjects(){
    active.textContent='项目 ('+new Set([...live.map(groupId),...projects.map(p=>p.id)]).size+')'
  }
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
    }else if(mode==='new'){
      note.textContent='选择项目，启动终端或开发助手。'
      for(const p of projects){
        if(!match(search.value,p.name,p.folder))continue
        row(p.name,p.folder+'  ·  选择启动方式').onclick=()=>confirmShell(p)
      }
    }else if(mode==='confirm'){
      if(!project?.ticket){note.textContent='新建终端需要 Mac 版 0.2.69 或更高版本，请更新并重新打开 Mini-Term。';return}
      const p=project
      const ticket=p.ticket
      const providers=p.providers||['zsh']
      if(!providers.includes(providerChoice))providerChoice='zsh'
      if(providers.length>1)for(const agent of providers){
        const tab=add(filters,'button',agent)
        tab.setAttribute('aria-pressed',String(agent===providerChoice))
        tab.onclick=()=>{if(!pending){providerChoice=agent;draw()}}
      }
      note.textContent='将在 Mac 的项目根目录打开 '+providerChoice+' 并共享给本机。'
      const button=row(providerChoice==='zsh'?'确认新建 Shell':'确认启动 '+providerChoice,p.name+' · '+p.folder)
      button.className='confirm-shell'
      button.onclick=async()=>{
        if(pending||!modal.open)return
        pending=true
        const n=version
        button.disabled=true
        note.textContent='正在 Mac 上启动 '+providerChoice+'…'
        try{
          const result=await rpc<{id:string}>('new-shell',ticket,{provider:providerChoice})
          if(modal.open&&n===version)select(result.id,true)
        }catch(e){
          if(n===version)note.textContent=String(e).includes('limit')?'本次外出授权已达到启动上限。':
            String(e).includes('io')?'无法启动，请检查项目目录和移动盘。':'未确认创建，请先查看共享项目。不会自动重试。'
        }finally{pending=false}
      }
      return
    }else if(mode==='projects'){
      for(const p of projects){
        if(!match(search.value,p.name,p.folder))continue
        row(p.name,p.folder+'   ›').onclick=()=>void showHistory(p)
      }
    }else{
      countProjects()
      note.textContent=catalogNotice||(live.length&&!live.some(p=>p.sync)?'已授权项目可以新建 Shell。已有终端需在 Mac 开启共享或双端同步。':'')
      const groups=groupByProject(live)
      for(const [key,items] of groups){
        const p=items[0]
        const labels=tabLabels(items,aliases)
        const matches=items.filter((item,i)=>match(search.value,item.project,item.directory,item.agent,item.tab,item.pane||'',labels[i],shellLabel(item)))
        if(!matches.length)continue
        const target=matches.find(m=>m.id===recent.get(key))??matches.find(m=>m.current)??matches[0]
        const b=row(p.project,items.length+' 个终端 · '+labels.join(' / ')+' · '+p.directory,items.some(m=>m.id===chosen))
        b.onclick=()=>select(target.id)
      }
      for(const p of projects){
        if(groups.has(p.id)||!match(search.value,p.name,p.folder))continue
        const b=row(p.name,'暂无共享终端 · '+p.folder)
        b.onclick=()=>confirmShell(p)
        const actions=add(list,'div')
        actions.className='project-actions'
        const start=add(actions,'button','＋ 新建 Shell')
        start.onclick=()=>confirmShell(p)
        const restore=add(actions,'button','恢复历史')
        restore.onclick=()=>void showHistory(p)
      }
    }
    if(!list.children.length&&!(mode==='live'&&catalogNotice))note.textContent=search.value?'没有匹配结果':mode==='live'?'暂无共享终端，可点「新建 Shell」或「恢复历史」。':'暂无可用记录'
    list.scrollTop=0
  }
  function enter(next:string){
    mode=next;search.value='';provider='全部'
    active.setAttribute('aria-pressed',String(mode==='live'))
    browse.setAttribute('aria-pressed',String(mode==='projects'||mode==='history'))
    create.setAttribute('aria-pressed',String(mode==='new'||mode==='confirm'))
    search.hidden=mode==='confirm'
    search.placeholder=mode==='new'?'搜索已授权项目或文件夹':'搜索项目名、文件夹、对话标题'
    back.hidden=mode!=='history'&&mode!=='confirm'
    title.textContent=mode==='history'?project!.name:mode==='confirm'||mode==='new'?'新建 Shell':'项目和对话'
    filters.replaceChildren();list.replaceChildren()
    note.textContent='正在读取…'
    return ++version
  }
  async function showAll(keepSearch=false){
    const query=search.value
    const n=enter('live')
    if(keepSearch)search.value=query
    catalogNotice='正在读取 Mac 已授权项目…'
    projects=[]
    draw()
    try{
      const data=await rpc<Project[]>('projects')
      if(n!==version)return
      projects=data
      catalogNotice=''
    }catch(error){
      if(n!==version)return
      catalogNotice=error instanceof Error&&error.message==='disabled'
        ?'尚未授权新建 Shell。请在 Mac「手机共享」选择「同步全部项目」并确认 8 小时。旧版请先勾选双端同步，再选全部项目。'
        :'项目读取失败，点「项目」重试。'
    }
    const top=list.scrollTop
    draw();list.scrollTop=top
    if(catalogNotice.startsWith('尚未授权'))setTimeout(()=>{
      if(n===version&&modal.open&&!document.hidden)void showAll(true)
    },4000)
  }
  async function showHistory(p:Project){
    project=p;history=[]
    const n=enter('history')
    try{
      const data=await rpc<History[]>('history',p.id)
      if(n===version){history=data;draw()}
    }catch{if(n===version)note.textContent='无法读取历史，请检查移动盘、Mac 版本和外出授权。'}
  }
  async function openTarget(t:Target){
    const matching=live.filter(item=>item.projectId===t.mid)
    const pane=t.pane?matching.find(item=>item.id===t.pane):
      matching.find(item=>item.id===t.last)??matching.find(item=>item.current)??matching[0]
    if(pane){pick(pane.id);return}
    if(t.pane&&matching.length){
      modal.showModal()
      enter('target')
      search.hidden=true
      title.textContent=matching[0].project
      note.textContent='所选对话已关闭或暂停共享，请选择当前可用的终端。'
      const labels=tabLabels(matching,aliases)
      matching.forEach((item,i)=>{
        row(labels[i],shellLabel(item)).onclick=()=>{
          if(live.some(p=>p.projectId===t.mid&&p.id===item.id))select(item.id)
          else note.textContent='这条对话已关闭，请重新选择。'
        }
      })
      return
    }
    modal.showModal()
    const n=enter('new')
    try{
      const data=await rpc<Project[]>('projects')
      if(n!==version)return
      const p=data.find(x=>x.id===t.mid)
      if(!p){note.textContent='该项目尚未登记或未授权。请检查移动盘和 Mac 的共享范围。';return}
      projects=data
      confirmShell(p,t.agent)
      if(t.pane)note.textContent='所选对话已关闭或暂停共享，可新建终端或选择「恢复历史」。'
    }catch{if(n===version)note.textContent='无法读取项目，请检查 Mac 是否已授权全部项目。'}
  }
  function confirmShell(p:Project,agent='zsh'){
    providerChoice=agent
    project=p;enter('confirm');draw()
  }
  async function showProjects(folder='',newShell=false){
    projects=[]
    const n=enter(newShell?'new':'projects')
    try{
      const data=await rpc<Project[]>('projects')
      if(n!==version)return
      projects=data
      if(newShell){
        const current=live.find(p=>p.id===chosen)
        projects.sort((a,b)=>Number(b.id===current?.projectId)-Number(a.id===current?.projectId))
        if(!projects.some(p=>p.ticket)){note.textContent='新建 Shell 需要 Mac 版 0.2.69 或更高版本，升级后请重新打开 Mini-Term。';return}
        draw();return
      }
      const exact=projects.filter(p=>p.folder===folder)
      if(folder&&exact.length===1)return void showHistory(exact[0])
      search.value=folder;draw()
      if(folder&&!exact.length)note.textContent='未找到已授权的同名目录，可清空搜索查看其他项目。'
    }catch(error){
      if(n!==version)return
      search.hidden=true
      const denied=error instanceof Error&&error.message==='disabled'
      note.textContent=denied?'手机已连接，Mac 尚未授权新建 Shell 和恢复对话。重启 Mini-Term 后需要重新授权。':'暂时无法读取项目，请检查 Mac 连接。新建 Shell 需要 0.2.69 或更高版本。'
      if(denied){
        add(list,'p','1. 在 Mac 打开「手机共享」。')
        add(list,'p','2. 选择「同步全部项目」。旧版请先勾选「双端同步」，再选「全部项目」。')
        add(list,'p','3. 确认同步 8 小时。仅授权单个终端不能新建 Shell。')
      }
      const retry=add(list,'button',denied?'已授权，重新读取项目':'重试')
      retry.className='confirm-shell'
      retry.onclick=()=>void showProjects(folder,newShell)
    }
  }
  back.onclick=()=>{if(!pending)void showProjects('',mode==='confirm')}
  browse.onclick=()=>{if(!pending)void showProjects()}
  create.onclick=()=>{if(!pending)void showProjects('',true)}
  shortcut.onclick=()=>{if(!pending){modal.showModal();void showProjects('',true)}}
  active.onclick=()=>{if(!pending)void showAll()}
  search.oninput=draw
  close.onclick=()=>modal.close()
  modal.onclose=()=>{version++;list.replaceChildren();history=[];projects=[];search.value=''}
  trigger.onclick=()=>{modal.showModal();void showAll()}
  return (items:Live[],id:string)=>{
    const gainedSync=!live.some(p=>p.sync)&&items.some(p=>p.sync)
    const changed=chosen!==id||live.length!==items.length||items.some((p,i)=>{
      const old=live[i]
      return p.id!==old.id||p.projectId!==old.projectId||p.project!==old.project||p.directory!==old.directory||
        p.agent!==old.agent||p.tab!==old.tab||p.pane!==old.pane||p.shellTitle!==old.shellTitle||
        p.current!==old.current||p.sync!==old.sync||p.pid!==old.pid
    })
    live=items;chosen=id
    const p=items.find(p=>p.id===id)
    trigger.textContent=p?p.project+' · '+items.filter(x=>groupId(x)===groupId(p)).length+' 个终端　⌄':'选择项目或终端　⌄'
    countProjects()
    if(target){
      const t=target;target=undefined;initial=''
      queueMicrotask(()=>void openTarget(t))
    }else if(initial){
      const folder=initial;initial='';modal.showModal();void showProjects(folder)
    }else if(gainedSync&&modal.open&&mode==='live'&&catalogNotice.startsWith('尚未授权')){
      void showAll(true)
    }else if(changed&&modal.open&&mode==='live'){const top=list.scrollTop;draw();list.scrollTop=top}
  }
}
