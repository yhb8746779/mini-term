import {copyPanel,outputText,selectedText,directSelection} from './outputCopy'
import {flattenDraft} from './draft'
import {agyrMenu} from './agyrMenu'
import {boardShortcuts,shellTabs,groupId,activity,type Live} from './shellTabs'
import {conversations,shellLabel} from './conversations'
import {createPicker} from './filePicker'
import {pairing} from './pairing'
import { phoneLink, newPairing } from './channel'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import './client.css'

type Pane = Live & {files?:boolean;shared:boolean;online:boolean}
type Frame = {
  reset:boolean; data:string; seq:number; rows:number; cols:number; ack:number; grant:string|null; waitingForLocal?:boolean
}

function element<K extends keyof HTMLElementTagNameMap>(tag:K, parent:HTMLElement, text='') {
  const el=document.createElement(tag)
  el.textContent=text
  parent.append(el)
  return el
}

let key=location.hash.slice(1)
const remote=location.pathname==='/terminal/'
history.replaceState(null,'',location.pathname)
let wire:Awaited<ReturnType<typeof phoneLink>>|undefined
let mac=false
let selected=''
let stopped=false
let saved=false
const paneKey='miniterm-last-pane'
function rememberPane(){
  try{if(selected&&wire&&saved)localStorage.setItem(paneKey,wire.identity.room+'.'+selected)}catch{}
}
const header=element('header',document.body)
element('strong',header,'MiniTerm Remote')
const status=element('span',header,'配对中')
const selector=element('select',document.body)
selector.setAttribute('aria-label','查看分屏')
const trigger=element('button',document.body,'选择项目或对话')
trigger.className='choose-chat'
trigger.hidden=true
let focusing=0
let revision=0
let livePanes:Pane[]=[]
let lastShortcuts=''
function rememberShortcuts(panes:Pane[]){
  if(!wire||!bars)return
  const data=JSON.stringify({expires:wire.identity.expires,items:boardShortcuts(panes,bars.aliases)})
  if(data===lastShortcuts)return
  try{sessionStorage.setItem('mini-pane-links',data);lastShortcuts=data}catch{}
}
const drafts=new Map<string,string>()
let linked=new Set<string>()
function choose(id:string,resumed=false){
  if(stopped||views.get(selected)?.busy)return
  revision++
  const ticket=revision
  if(linked.has(id)||resumed){
    focusing=ticket
    void rpc('focus',id).catch(()=>{}).finally(()=>{if(focusing===ticket){focusing=0;revision++}})
  }
  if(selected===id)return
  selected=id
  rememberPane()
  for(const view of views.values())view.dispose()
  bars?.update(livePanes,id)
  picker?.(livePanes,id)
}
const bars=remote?shellTabs(trigger,choose,async(id,title)=>{
  const grant=views.get(id)?.grant
  if(!grant)throw Error('readonly')
  await rpc('rename',id,{title,grant})
}):undefined
const picker=bars?conversations(trigger,rpc,choose,bars.recent,bars.aliases):undefined
const grid=element('main',document.body)
const empty=element('p',document.body,'等待 Mac 开启共享')
const views=new Map<string,View>()

async function rpc<T>(op:string,id?:string,extra:object={}):Promise<T>{
  if(remote){
    if(!wire)throw Error('offline')
    return wire.rpc<T>({op,id,...extra})
  }
  const result=await fetch('/rpc',{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:JSON.stringify({op,id,...extra}),cache:'no-store',signal:AbortSignal.timeout(1800),
  })
  if(!result.ok) throw Error('凭据已过期，请重新配对')
  const value=await result.json()
  if(value.error) throw Error(value.error)
  return value
}

class View {
  root=element('section',grid)
  title=element('b',this.root)
  controls=element('nav',this.root)
  screen=element('article',this.root)
  notice=element('small',this.root)
  draft=element('textarea',this.root)
  receipt=element('small',this.root)
  keys=element('nav',this.root)
  term=new Terminal({disableStdin:true,cols:80,rows:24,fontSize:12,scrollback:4000,theme:{background:'#10171f'}})
  picker?:ReturnType<typeof createPicker>
  touch=0
  follow=true
  resize?:ResizeObserver
  latest?:HTMLTextAreaElement
  copier?:ReturnType<typeof copyPanel>
  selection?:ReturnType<typeof directSelection>
  request=0
  menu?:HTMLElement
  menuList?:HTMLElement
  menuTitle?:HTMLElement
  previousMenu=''
  renderMenu(){
    if(!this.menu||!this.menuList||!this.menuTitle)return
    const state=agyrMenu(this.term.buffer.active)
    const key=state?JSON.stringify(state):''
    if(key===this.previousMenu)return
    const opening=!this.previousMenu
    this.previousMenu=key
    this.menu.hidden=!state
    this.menuList.replaceChildren()
    if(!state){this.follow=true;return}
    if(opening)this.menu.scrollIntoView({block:'nearest'})
    this.menuTitle.textContent='AGYR 历史 · '+state.prompt
    let active:HTMLElement|undefined
    for(const entry of state.entries){
      const row=element('div',this.menuList,entry.label)
      if(entry.selected){row.setAttribute('aria-current','true');active=row}
    }
    if(!state.entries.length)element('div',this.menuList,'暂无匹配，按退格修改搜索词')
    if(active)this.menuList.scrollTop=active.offsetTop-(this.menuList.clientHeight-active.offsetHeight)/2
    if(!active&&state.entries.length)this.menuTitle.textContent+=' · 请核对终端高亮'
  }
  tailTop=0
  scrollToOutput(){
    const b=this.term.buffer.active
    let row=this.term.rows-1
    while(row>b.cursorY&&!b.getLine(b.baseY+row)?.translateToString(true))row--
    const height=this.screen.querySelector('.xterm-screen')?.clientHeight||this.screen.scrollHeight
    const end=Math.ceil(height*(row+1)/this.term.rows)+12
    this.tailTop=Math.max(0,Math.min(this.screen.scrollHeight,end)-this.screen.clientHeight)
    this.screen.scrollTop=this.previousMenu?0:this.tailTop
  }
  bottom(){
    this.follow=true
    this.term.scrollToBottom()
    this.scrollToOutput()
    this.screen.scrollLeft=0
    if(this.latest)this.latest.scrollTop=this.previousMenu?0:this.latest.scrollHeight
  }
  refreshText(){
    if(!this.latest||this.latest.hidden)return
    const el=this.latest
    if(this.selection?.held())return
    const value=outputText(this.term.buffer.active)||'等待终端输出…'
    if(value===el.value)return
    const end=el.scrollHeight-el.clientHeight-el.scrollTop<12
    const top=el.scrollTop
    el.value=value
    if(this.previousMenu)el.scrollTop=0
    else el.scrollTop=end?el.scrollHeight:top
  }
  seq=0
  ack=0
  grant:string|null=null
  fresh=0
  busy=false
  readonlyHint=""
  id:string
  share:HTMLButtonElement
  allow:HTMLButtonElement

  constructor(p:Pane) {
    this.id=p.id
    this.receipt.hidden=true
    this.receipt.setAttribute('role','status')
    this.keys.addEventListener('mousedown',event=>{
      if(document.activeElement===this.draft)event.preventDefault()
    })
    const viewport=element('div',this.screen)
    this.term.open(viewport)
    if(remote){
      this.resize=new ResizeObserver(()=>{
        if(this.follow)this.scrollToOutput()
      })
      this.resize.observe(this.screen)
      this.resize.observe(viewport)
      this.screen.addEventListener('scroll',()=>{
        this.follow=this.screen.scrollTop>=this.tailTop-5 &&
          this.term.buffer.active.viewportY===this.term.buffer.active.baseY
      })
      this.screen.addEventListener('touchstart',e=>{this.touch=e.touches[0].clientY},{passive:true})
      this.screen.addEventListener('touchmove',e=>{
        if(e.touches.length!==1)return
        const dy=this.touch-e.touches[0].clientY
        if(Math.abs(dy)<4)return
        this.touch=e.touches[0].clientY
        const b=this.term.buffer.active
        const before=this.screen.scrollTop
        if(dy<0||b.viewportY===b.baseY)this.screen.scrollTop+=dy
        const remaining=dy-(this.screen.scrollTop-before)
        if(Math.abs(remaining)>2)this.term.scrollLines(Math.sign(remaining)*Math.ceil(Math.abs(remaining)/15))
        this.follow=this.screen.scrollTop>=this.tailTop-5&&b.viewportY===b.baseY
      },{passive:true})
    }
    this.draft.placeholder='换行自动合并，发送会执行，仅输入不执行'
    this.draft.value=drafts.get(p.id)||''
    this.draft.autocomplete='off'
    this.draft.spellcheck=false
    this.draft.setAttribute('aria-label','分屏 '+p.split+' 输入')
    const button=(parent:HTMLElement,label:string,click:()=>void)=>{
      const el=element('button',parent,label)
      el.onclick=click
      return el
    }
    if(remote)this.picker=createPicker(this.controls,this.draft,(folder,start)=>rpc('files',this.id,{folder,start}))
    this.share=button(this.controls,'',()=>this.change(this.share.dataset.op!))
    this.allow=button(this.controls,'',()=>this.change(this.allow.dataset.op!))
    this.share.hidden=this.allow.hidden=!mac
    if(remote){
      const menu=this.menu=element('div',this.root)
      this.screen.before(menu)
      menu.hidden=true
      menu.className='agyr-menu'
      this.menuTitle=element('strong',menu)
      this.menuList=element('div',menu)
      const actions=element('div',menu)
      for(const [label,data] of [['↑ 上一条','\x1b[A'],['↓ 下一条','\x1b[B'],['确认','\r'],['退出','\x1b']]){
        button(actions,label,()=>{
          if(menu.hidden||!this.previousMenu||this.busy)return
          if(data==='\r'||data==='\x1b'){
            for(const b of actions.querySelectorAll('button'))b.disabled=true
            setTimeout(()=>{for(const b of actions.querySelectorAll('button'))b.disabled=false},900)
          }
          void this.send(data,false)
        })
      }
      const output=this.latest=element('textarea',this.root)
      output.readOnly=true
      output.spellcheck=false
      output.inputMode='none'
      output.setAttribute('aria-label','文字视图，长按回答可选取复制')
      this.screen.after(output)
      output.className='latest-output'
      this.screen.hidden=true
      this.selection=directSelection(output,()=>this.refreshText())
      const copier=this.copier=copyPanel()
      const modes=element('div',this.controls)
      modes.className='output-modes'
      const reading=button(modes,'文字',()=>switchMode(true))
      const terminal=button(modes,'终端',()=>switchMode(false))
      const switchMode=(read:boolean)=>{
        reading.setAttribute('aria-pressed',String(read))
        terminal.setAttribute('aria-pressed',String(!read))
        output.hidden=!read
        this.screen.hidden=read
        output.setSelectionRange(0,0)
        this.refreshText()
        this.bottom()
      }
      switchMode(true)
      const copy=button(this.controls,'复制',async()=>{
        const selection=output.hidden?this.term.getSelection():selectedText(output)
        if(selection){
          try{
            await navigator.clipboard.writeText(selection)
            copy.textContent='已复制'
            setTimeout(()=>{copy.textContent='复制'},1500)
            return
          }catch{/* Offer native selection in the snapshot when clipboard access is denied. */}
        }
        copier.open(selection||outputText(this.term.buffer.active,Infinity),!!selection)
      })
      copy.onmousedown=e=>e.preventDefault()
    }
    button(this.controls,'↓ 最新',()=>{
      this.latest?.setSelectionRange(0,0)
      this.refreshText()
      this.bottom()
    })
    button(this.keys,'发送 ↵',()=>this.send(this.draft.value,true,true))
    button(this.keys,'仅输入',()=>this.send(this.draft.value,true))
    for(const [label,data] of Object.entries({
      '回车':'\r','↑':'\x1b[A','↓':'\x1b[B','←':'\x1b[D','→':'\x1b[C',
      Esc:'\x1b',Tab:'\t','Ctrl+C':'\x03','退格':'\x7f',
    })) button(this.keys,label,()=>this.send(data,false))
    this.lock()
  }
  lock(){
    this.request++
    this.fresh=0
    this.grant=null
    this.picker?.update(false)
    this.enable()
  }
  enable(){
    const disabled=this.busy || performance.now()>=this.fresh || (!mac && !this.grant)
    this.draft.readOnly=this.busy
    for(const b of this.keys.querySelectorAll('button')){
      b.disabled=remote?this.busy:disabled
      b.classList.toggle('locked',disabled)
    }
  }
  async change(op:string){
    try {await rpc(op,this.id)}
    catch (e) {this.notice.textContent=e instanceof Error && e.message==='local-input'
      ? '请先结束电脑上尚未提交的输入' : '权限变更失败，请检查连接'}
  }
  report(message:string){
    this.receipt.hidden=false
    this.receipt.textContent=new Date().toLocaleTimeString('zh-CN',{hour12:false})+' · '+message
    this.receipt.scrollIntoView({block:'nearest'})
  }
  async send(data:string,draft:boolean,submit=false){
    if(this.busy)return
    if(!navigator.onLine||document.hidden||(remote&&!wire?.connected())){
      this.report('手机未连接，未发送。请等连接恢复。')
      return
    }
    if(draft)data=flattenDraft(data)
    if(!data){this.report('请先输入内容，空行请点回车');return}
    if(draft && (new TextEncoder().encode(data).length>1024 || /[\x00-\x1f\x7f]/.test(data))){
      this.report('合并后最多 1024 字节，控制键请单独点击。')
      return
    }
    this.busy=true
    this.enable()
    const ticket=++this.request
    if(performance.now()>=this.fresh||(!mac&&!this.grant)){
      this.report('正在确认当前终端的输入权限…')
      try{
        const frame=await rpc<Frame>('read',this.id,{after:this.seq})
        if(ticket!==this.request||views.get(this.id)!==this||document.hidden||!navigator.onLine)throw Error('stale')
        if(!mac&&!frame.grant){
          this.report(frame.waitingForLocal?'Mac 正在输入，未发送。':'终端只读，未发送。')
          this.busy=false
          this.enable()
          return
        }
        this.grant=frame.grant
        this.ack=frame.ack
      }catch{
        this.busy=false
        this.lock()
        this.report('未能确认终端连接，未发送。')
        return
      }
    }
    const grant=this.grant
    const first=this.ack+1
    let wrote=false
    this.report('正在写入 Mac 终端…')
    const write=async(text:string,event:number)=>{
      if(ticket!==this.request||views.get(this.id)!==this||grant!==this.grant||!navigator.onLine||document.hidden)throw Error('stale')
      const result=await rpc<{ack:number}>('input',this.id,{data:text,event,grant})
      if(!mac && (result.ack!==event||('duplicate' in result&&result.duplicate))) throw Error('ack')
      this.ack=result.ack
    }
    try {
      await write(data,first)
      wrote=true
      if(draft)this.draft.value=''
      if(submit){
        this.report('Mac 已收到文字，正在发送回车…')
        // Let interactive CLIs finish processing pasted text before Enter.
        await new Promise(done=>setTimeout(done,160))
        await write('\r',first+1)
      }
      this.bottom()
      this.report(submit?'Mac 终端已收到文字和回车，等待程序响应':draft?'已输入，尚未按回车':'按键已送达')
    } catch {
      this.lock()
      this.report(wrote?'文字已输入，回车未确认，请检查终端，勿重复发送。':'未确认送达，请核对终端。不会自动重发。')
    } finally {
      this.busy=false
      this.enable()
    }
  }
  async update(p:Pane){
    this.picker?.update(!!p.files)
    const label=shellLabel(p)+(p.activity&&p.activity!=='idle'?' · '+activity(p)[1]:'')+' · '+
      (mac && p.online?' · 手机在线':'')
    this.share.textContent=p.shared?'暂停共享':'开启共享'
    this.share.dataset.op=p.shared?'pause':'share'
    this.allow.disabled=!p.online
    this.allow.textContent=p.writable?'撤销输入':'授权 60 秒'
    this.allow.dataset.op=p.writable?'readonly':'allow'
    const start=performance.now(),request=this.request
    const frame=await rpc<Frame>('read',p.id,{after:this.seq})
    if(views.get(p.id)!==this) return
    const tail=!this.seq||frame.reset||this.follow
    if(frame.reset){
      this.term.reset()
      this.notice.textContent='早期输出已截断，已从保留内容重新同步'
    }
    if(frame.cols!==this.term.cols || frame.rows!==this.term.rows) this.term.resize(frame.cols,frame.rows)
    if(frame.data) await new Promise<void>(done=>this.term.write(frame.data,done))
    if(views.get(p.id)!==this)return
    if(frame.data||frame.reset||!this.seq){
      this.renderMenu()
      this.refreshText()
      if(tail){
        this.follow=true
        this.term.scrollToBottom()
        this.scrollToOutput()
      }
    }
    this.seq=frame.seq
    if(!this.busy&&request===this.request) {
      this.title.textContent=label+(frame.grant?'可输入':p.shared?'只读':'未共享')
      this.readonlyHint=frame.waitingForLocal?'Mac 输入中，停止约 1.2 秒后自动恢复。未发送。':'当前只读，未发送。请在 Mac「手机共享」找到 PID '+p.pid+(p.sync?'，点「恢复手机输入」。旧版点「外出授权 4 小时」。':'，授权输入。')
      if(remote&&!frame.grant)this.notice.textContent=this.readonlyHint
      if(frame.grant&&/^(当前只读|连接未就绪|Mac 输入中)/.test(this.notice.textContent||''))this.notice.textContent='已连接，可以输入'
      this.ack=this.grant===frame.grant?Math.max(this.ack,frame.ack):frame.ack
      this.grant=frame.grant
      this.fresh=start+2400
      this.enable()
    }
  }
  dispose(){
    if(remote&&!stopped&&this.draft.value&&!this.busy&&livePanes.some(p=>p.id===this.id))drafts.set(this.id,this.draft.value)
    else drafts.delete(this.id)
    this.lock()
    this.resize?.disconnect()
    this.picker?.dispose()
    this.selection?.dispose()
    this.copier?.dispose()
    this.term.dispose()
    this.root.remove()
    views.delete(this.id)
  }
}

selector.onchange=()=>{
  selected=selector.value
  rememberPane()
  for(const view of views.values()) view.dispose()
}
function offline(){
  status.textContent=remote?'连接中 · 禁止输入':'已断开 · 禁止输入'
  for(const view of views.values()) view.lock()
}
window.addEventListener('offline',offline)
async function poll(){
  try {
    if (!navigator.onLine || (remote&&(document.hidden||!wire?.connected()))) throw Error()
    const ticket=revision
    const list=await rpc<Pane[]>('list')
    if(ticket!==revision){setTimeout(poll,40);return}
    if(stopped)return
    if(remote){
      for(const id of drafts.keys())if(!list.some(p=>p.id===id))drafts.delete(id)
      const previous=livePanes.find(p=>p.id===selected)
      livePanes=list
      if(previous&&!list.some(p=>p.id===selected)){
        selected=list.find(p=>groupId(p)===groupId(previous))?.id||''
      }
      linked=new Set(list.filter(p=>p.sync).map(p=>p.id))
      const current=list.find(p=>p.sync&&p.current)
      const view=views.get(selected)
      if(current&&selected!==current.id&&!focusing&&!view?.busy&&!view?.draft.value&&!view?.selection?.held()&&
        !document.querySelector('dialog[open]')){
        selected=current.id
        rememberPane()
      }
    }
    if(list.length&&!list.some(p=>p.id===selected)){selected=list[0].id;rememberPane()}
    if(remote){
      trigger.hidden=false;bars?.update(list,selected);picker?.(list,selected)
      rememberShortcuts(list)
      const activeProject=list.find(p=>p.id===selected)?.projectId
      if(activeProject)try{sessionStorage.setItem('mini-last-'+activeProject,selected)}catch{}
    }
    if(!mac&&!remote){
      const options=list.map(p=>new Option(
        [p.project,p.directory,p.tab,'分屏 '+p.split,p.agent,p.writable?'可输入':'只读'].join(' · '),p.id))
      if(selector.innerHTML!==options.map(o=>o.outerHTML).join('')) selector.replaceChildren(...options)
      selector.value=selected
    }
    empty.hidden=!!list.length
    selector.hidden=remote || mac || !list.length
    const active=list.filter(p=>mac || p.id===selected)
    for(const view of views.values()) if(!active.some(p=>p.id===view.id)) view.dispose()
    await Promise.all(active.map(p=>{
      if(!views.has(p.id)) views.set(p.id,new View(p))
      return views.get(p.id)!.update(p)
    }))
    if(remote&&!list.length)empty.textContent='已连接，暂无共享终端。点「＋」新建 Shell，或在 Mac 的「手机共享」里开启双端同步并确认授权。'
    status.textContent=remote?(list.some(p=>p.sync)?'已连接 · 双端同步':list.length?'已连接 · 仅共享所选终端':'已连接 · 暂无共享'):(mac?'Mac':'手机')+' · 已连接 · 本机测试'
  } catch {if(!stopped)offline()}
  if(!stopped)setTimeout(poll,document.hidden?800:300)
}
async function join(){
  selector.hidden=true
  document.body.classList.add('phone')
  status.textContent='正在连接'
  const back=element('a',header,'项目看板');back.href='/';back.rel='noopener'
  const previous=await pairing().catch(()=>undefined)
  if(previous&&(!key||key.split('.')[0]===previous.room)){
    key=''
    saved=true
    try{
      const [room,pane]=(localStorage.getItem(paneKey)||'').split('.')
      if(room===previous.room)selected=pane||''
    }catch{}
  }
  if(!key&&!previous){
    status.textContent='尚未配对'
    const welcome=element('section',grid)
    welcome.className='welcome'
    empty.hidden=true;selector.hidden=true
    element('small',welcome,'MINITERM　/　REMOTE')
    element('h1',welcome,'连接 Mac 上的终端')
    element('p',welcome,'1　打开 Mini-Term，点击设置旁的「手机共享」即可显示二维码。')
    element('p',welcome,'2　用手机相机扫描二维码，或在下方粘贴 Mac 生成的配对链接。')
    element('p',welcome,'3　默认扫码后全部项目双端同步 8 小时。点顶部项目名可切换或新建终端。')
    const field=element('input',welcome)
    field.type='password';field.autocomplete='off';field.placeholder='配对链接 · 5 分钟内有效';field.setAttribute('aria-label','配对链接')
    const connect=element('button',welcome,'连接终端')
    const msg=element('small',welcome)
    connect.onclick=()=>{
      try{
        const address=new URL(field.value.trim())
        if(address.origin!==location.origin||address.pathname!=='/terminal/'||!/^#[\w-]{32}\.[\w-]{43}$/.test(address.hash))throw Error()
        key=address.hash.slice(1);field.value='';welcome.remove();back.remove();empty.hidden=false
        void join().catch(()=>{status.textContent='请重新配对'})
      }catch{msg.textContent='链接无效。请从 Mac 的手机共享面板重新复制。'}
    }
    element('small',welcome,'配对链接仅供本人使用。本次共享期间，此浏览器会记住配对，最长 8 小时。仅在自己的手机上使用。')
    return
  }
  const auth=async(path:string,body:object)=>fetch('/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  if(!(await auth('projects',{})).ok){
    status.textContent='请先登录'
    empty.textContent='请使用看板密码登录，配对成功后本机最长记住 8 小时。'
    const form=element('form',document.body)
    const pass=element('input',form);pass.type='password';pass.placeholder='看板密码';pass.autocomplete='current-password'
    element('button',form,'登录并连接')
    await new Promise<void>(done=>{form.onsubmit=async e=>{
      e.preventDefault()
      try{
        const r=await auth('login',{password:pass.value})
        if(r.ok){pass.value='';form.remove();done()}
        else status.textContent=r.status===429?'请稍后重试':'密码错误'
      }catch{status.textContent='网络异常'}
    }})
  }
  empty.textContent='暂无共享终端。已获外出授权时，点右上角「＋」即可新建 Shell。'
  const identity=key?await newPairing(key):previous!
  key=''
  const bus=typeof BroadcastChannel==='function'?new BroadcastChannel('miniterm-remote-v1'):null
  const forget=element('button',header,'忘记配对')
  const expiry=setTimeout(()=>void clearPair(),Math.max(0,identity.expires-Date.now()))
  function stop(leavePage=false){
    stopped=true;clearTimeout(expiry);bus?.close();wire?.close()
    if(!leavePage)try{sessionStorage.removeItem('mini-pane-links')}catch{}
    for(const view of views.values())view.dispose()
    selector.hidden=true;trigger.hidden=true;drafts.clear();bars?.clear()
    document.querySelector<HTMLDialogElement>('.conversations')?.close()
  }
  async function clearPair(){
    bus?.postMessage('logout')
    stop()
    try{localStorage.removeItem(paneKey)}catch{}
    await pairing(null).catch(()=>{})
    location.replace('/terminal/')
  }
  forget.onclick=()=>{if(confirm('清除本机配对后，需要在 Mac 重新开启配对。确定继续？'))void clearPair()}
  if(bus){
    bus.onmessage=e=>{
      if(e.data==='logout'){stop();location.replace('/');return}
      if(e.data!==identity.room)return
      stop();forget.remove()
      status.textContent='已在其他页面打开'
      empty.hidden=false;empty.textContent=''
      element('button',empty,'在本页继续').onclick=()=>location.reload()
    }
    bus.postMessage(identity.room)
  }
  let seen=false
  wire=await phoneLink(location.origin,identity,s=>{
    if(stopped)return
    if(s==='connected'){
      seen=true
      if(!saved)void pairing(identity).then(()=>{saved=true;rememberPane()}).catch(()=>{})
    }else offline()
    if(s==='waiting')status.textContent='等待电脑连接'
    if(s==='disconnected')status.textContent='正在恢复连接'
  })
  const check=setTimeout(()=>{
    if(!seen&&!stopped)empty.textContent='正在等待 Mac。若电脑已关闭共享或已重启，请在 Mac 重新开启配对并扫码。'
  },15000)
  window.addEventListener('pagehide',()=>{clearTimeout(check);stop(true)})
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
  function resume(){
    if(stopped||document.hidden)return
    if(Date.now()>=identity.expires){void clearPair();return}
    wire?.wake()
  }
  window.addEventListener('online',resume)
  document.addEventListener('visibilitychange',()=>{if(document.hidden)offline();else resume()})
  poll()
}
if(remote)window.addEventListener('hashchange',()=>{
  if(/^#[\w-]{32}\.[\w-]{43}$/.test(location.hash))location.reload()
})
if(remote)join().catch(()=>{status.textContent='连接失败，请检查网络'
  element('button',header,'重试').onclick=()=>location.reload()})
else rpc<{role:string;key:string}>('pair').then(session=>{
  key=session.key
  mac=session.role==='mac'
  document.body.classList.toggle('desktop',mac)
  if(mac){
    const revoke=element('button',header,'解除手机配对')
    revoke.onclick=async()=>{
      try {
        await rpc('unpair')
        revoke.disabled=true
        revoke.textContent='已解除配对'
      } catch {offline()}
    }
  }
  poll()
}).catch(()=>{status.textContent='配对失败 · 请使用新的试用链接'})
