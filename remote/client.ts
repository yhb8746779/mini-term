import {createPicker} from './filePicker'
import { phoneLink } from './channel'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import './client.css'

type Pane = {
  id:string; pid:number; project:string; directory:string; tab:string; split:number
  files?:boolean; agent:string; shared:boolean; online:boolean; writable:boolean
}
type Frame = {
  reset:boolean; data:string; seq:number; rows:number; cols:number; ack:number; grant:string|null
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
const header=element('header',document.body)
element('strong',header,'MiniTerm Remote')
const status=element('span',header,'配对中')
const selector=element('select',document.body)
selector.setAttribute('aria-label','查看分屏')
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
  keys=element('nav',this.root)
  term=new Terminal({disableStdin:true,cols:80,rows:24,fontSize:12,scrollback:4000,theme:{background:'#10171f'}})
  picker?:ReturnType<typeof createPicker>
  touch=0
  seq=0
  ack=0
  grant:string|null=null
  fresh=0
  busy=false
  id:string
  share:HTMLButtonElement
  allow:HTMLButtonElement

  constructor(p:Pane) {
    this.id=p.id
    const viewport=element('div',this.screen)
    this.term.open(viewport)
    if(remote){
      this.screen.addEventListener('touchstart',e=>{this.touch=e.touches[0].clientY},{passive:true})
      this.screen.addEventListener('touchmove',e=>{
        if(e.touches.length!==1)return
        const dy=this.touch-e.touches[0].clientY
        if(Math.abs(dy)>=15){this.term.scrollLines(Math.trunc(dy/15));this.touch=e.touches[0].clientY}
      },{passive:true})
    }
    this.draft.placeholder='输入或粘贴，发送后另按回车'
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
    button(this.controls,'↓ 底部',()=>this.term.scrollToBottom())
    button(this.keys,'发送',()=>this.send(this.draft.value,true))
    for(const [label,data] of Object.entries({
      '回车':'\r','↑':'\x1b[A','↓':'\x1b[B','←':'\x1b[D','→':'\x1b[C',
      Esc:'\x1b',Tab:'\t','Ctrl+C':'\x03','退格':'\x7f',
    })) button(this.keys,label,()=>this.send(data,false))
    this.lock()
  }
  lock(){
    this.fresh=0
    this.grant=null
    this.picker?.update(false)
    this.enable()
  }
  enable(){
    const disabled=this.busy || performance.now()>=this.fresh || (!mac && !this.grant)
    this.draft.readOnly=this.busy
    for(const b of this.keys.querySelectorAll('button')) b.disabled=disabled
  }
  async change(op:string){
    try {await rpc(op,this.id)}
    catch (e) {this.notice.textContent=e instanceof Error && e.message==='local-input'
      ? '请先结束电脑上尚未提交的输入' : '权限变更失败，请检查连接'}
  }
  async send(data:string,draft:boolean){
    if(!data || this.busy || !navigator.onLine || performance.now()>=this.fresh || (!mac&&!this.grant)) return
    if(draft && (new TextEncoder().encode(data).length>1024 || /[\x00-\x1f\x7f]/.test(data))){
      this.notice.textContent='请发送单行文本，最多 1024 字节。控制键请单独点击。'
      return
    }
    this.busy=true
    this.enable()
    const event=this.ack+1
    try {
      const result=await rpc<{ack:number}>('input',this.id,{data,event,grant:this.grant})
      if(!mac && result.ack!==event) throw Error('ack')
      this.ack=result.ack
      if(draft) this.draft.value=''
      this.notice.textContent='已送达 PTY'
    } catch {
      this.lock()
      this.notice.textContent='未确认送达，请核对终端。不会自动重发。'
    } finally {
      this.busy=false
      this.enable()
    }
  }
  async update(p:Pane){
    this.picker?.update(!!p.files)
    this.title.textContent='分屏 '+p.split+' · PID '+p.pid+' · '+(p.writable?'可输入':p.shared?'只读':'未共享')+
      (mac && p.online?' · 手机在线':'')
    this.share.textContent=p.shared?'暂停共享':'开启共享'
    this.share.dataset.op=p.shared?'pause':'share'
    this.allow.disabled=!p.online
    this.allow.textContent=p.writable?'撤销输入':'授权 60 秒'
    this.allow.dataset.op=p.writable?'readonly':'allow'
    const start=performance.now()
    const frame=await rpc<Frame>('read',p.id,{after:this.seq})
    if(views.get(p.id)!==this) return
    if(frame.reset){
      this.term.reset()
      this.notice.textContent='早期输出已截断，已从保留内容重新同步'
    }
    if(frame.cols!==this.term.cols || frame.rows!==this.term.rows) this.term.resize(frame.cols,frame.rows)
    if(frame.data) await new Promise<void>(done=>this.term.write(frame.data,done))
    this.seq=frame.seq
    if(!this.busy) {
      this.ack=this.grant===frame.grant?Math.max(this.ack,frame.ack):frame.ack
      this.grant=frame.grant
      this.fresh=start+1500
      this.enable()
    }
  }
  dispose(){
    this.lock()
    this.picker?.dispose()
    this.term.dispose()
    this.root.remove()
    views.delete(this.id)
  }
}

selector.onchange=()=>{
  selected=selector.value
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
    const list=await rpc<Pane[]>('list')
    if(!list.some(p=>p.id===selected)) selected=list[0]?.id??''
    if(!mac){
      const options=list.map(p=>new Option(
        [p.project,p.directory,p.tab,'分屏 '+p.split,p.agent,p.writable?'可输入':'只读'].join(' · '),p.id))
      if(selector.innerHTML!==options.map(o=>o.outerHTML).join('')) selector.replaceChildren(...options)
      selector.value=selected
    }
    empty.hidden=!!list.length
    selector.hidden=mac || !list.length
    const active=list.filter(p=>mac || p.id===selected)
    for(const view of views.values()) if(!active.some(p=>p.id===view.id)) view.dispose()
    await Promise.all(active.map(p=>{
      if(!views.has(p.id)) views.set(p.id,new View(p))
      return views.get(p.id)!.update(p)
    }))
    status.textContent=remote?'已连接 · 加密传输':(mac?'Mac':'手机')+' · 已连接 · 本机测试'
  } catch {offline()}
  setTimeout(poll,document.hidden?1800:300)
}
async function join(){
  selector.hidden=true
  document.body.classList.add('phone')
  status.textContent='正在连接'
  const back=element('a',header,'项目看板');back.href='/';back.target='_blank';back.rel='noopener'
  if(!key){
    status.textContent='尚未配对'
    const welcome=element('section',grid)
    welcome.className='welcome'
    empty.hidden=true;selector.hidden=true
    element('small',welcome,'MINITERM　/　REMOTE LAB')
    element('h1',welcome,'连接 Mac 上的终端')
    element('p',welcome,'1　打开 MiniTerm Remote Lab，点击右下角「手机共享」，选择「开启配对」。')
    element('p',welcome,'2　用手机相机扫描二维码，或在下方粘贴 Mac 生成的配对链接。')
    element('p',welcome,'3　在 Mac 选择共享的分屏。默认只读，需要输入时另行授权。')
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
    element('small',welcome,'配对链接仅供本人使用。切换其他应用时请保留本页，刷新或关闭后需要重新配对。')
    return
  }
  const auth=async(path:string,body:object)=>fetch('/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  if(!(await auth('projects',{})).ok){
    status.textContent='请先登录'
    empty.textContent='请使用看板密码登录，配对链接仅在本页保留。'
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
  empty.textContent='等待 Mac 开启共享'
  let seen=false
  wire=await phoneLink(location.origin,key,s=>{
    if(s==='connected')seen=true
    if(s!=='connected')offline()
    if(s==='waiting')status.textContent='等待电脑连接'
    if(s==='disconnected')status.textContent='重连中 · 只读'
  })
  const check=setTimeout(()=>{
    if(!seen){wire?.close();empty.textContent='未能连接，请在 Mac 关闭当前配对并重新扫码。'}
  },300000)
  key=''
  const stop=element('button',header,'断开')
  stop.onclick=()=>{wire?.close();location.replace('/')}
  window.addEventListener('pagehide',()=>{clearTimeout(check);wire?.close();for(const view of views.values())view.dispose()})
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
  document.addEventListener('visibilitychange',()=>{if(document.hidden)offline()})
  poll()
}
if(remote)join().catch(()=>{status.textContent='连接失败，请重新扫码'})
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
