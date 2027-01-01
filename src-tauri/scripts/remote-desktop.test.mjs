// Run after build-remote.sh with node --experimental-transform-types --test
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import xterm from '@xterm/xterm'
import serialize from '@xterm/addon-serialize'
import {DesktopShare} from '../../src/utils/desktopShare.ts'
import {createPtyWriteQueue} from '../../src/utils/ptyWriteQueue.ts'

const screen = {cols:80, rows:24, snapshot:()=> 'new snapshot'}
const read = (s,after=0)=>s.handle({op:'read',after})
test('bundle PTY -> xterm snapshot -> authorized phone input -> desktop output', {timeout:10000},async t=>{
  const exe='.cache/remote-target/debug/bundle/macos/MiniTerm Remote Lab.app/Contents/MacOS/tauri-app'
  const child=spawn(exe,['--remote-smoke'],{stdio:['pipe','pipe','inherit'],env:{PATH:'/usr/bin:/bin'}})
  t.after(()=>child.kill())
  const finished=once(child,'close')
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const first=(await lines.next()).value
  assert.match(first,/^ready \d+$/)
  const term=new xterm.Terminal({cols:80,rows:24})
  const addon=new serialize.SerializeAddon()
  term.loadAddon(addon)
  t.after(()=>term.dispose())
  const write=data=>new Promise(resolve=>term.write(data+'\r\n',resolve))
  await write(first)
  const pid=Number(first.split(' ')[1])
  let count=0
  const s=new DesktopShare(1,pid,'a',{...screen,snapshot:()=>addon.serialize({scrollback:300})},
    createPtyWriteQueue(async(_,data)=>{count++; child.stdin.end(data)}))
  assert.equal((await read(s)).error,'hidden')
  s.toggle(true)
  const frame=await read(s)
  assert.ok(frame.data.includes(first))
  const input={op:'input',event:1,data:'手机接手\n'}
  assert.equal((await s.handle(input)).error,'readonly')
  assert.ok(s.allow())
  input.grant=(await read(s)).grant
  const replies=await Promise.all([s.handle(input),s.handle(input)])
  assert.deepEqual(replies.map(x=>x.ack),[1,1])
  assert.equal(count,1)
  const reply=(await lines.next()).value
  assert.equal(reply,'reply '+pid+' 手机接手')
  await write(reply)
  s.output(reply)
  assert.equal((await read(s,frame.seq)).data,reply)
  assert.equal((await finished)[0],0)
})
test('local takeover cancels queued writes, resize and overflow force snapshots',async()=>{
  let count=0
  const s=new DesktopShare(1,2,'a',screen,createPtyWriteQueue(async()=>{count++}))
  s.toggle(true)
  const start=await read(s)
  s.allow()
  const input={op:'input',grant:s.grant,event:1,data:'remote'}
  const pending=s.handle(input)
  s.local()
  assert.ok((await pending).error)
  assert.equal(count,0)
  assert.equal((await s.handle(input)).error,'readonly')
  s.output('x'.repeat(262145))
  const overflow=await read(s,start.seq)
  assert.ok(overflow.reset)
  assert.equal(overflow.data,'new snapshot')
  s.resize()
  assert.ok((await read(s,overflow.seq)).reset)
  s.disconnect()
  assert.equal(s.online,false)
  assert.equal(s.grant,null)
  assert.equal((await s.handle({op:'allow'})).error,'denied')
})

test('moving panes changes metadata but retains instance and desktop focus', async()=>{
  const {remoteSessions}=await import('../../src/utils/remoteSessions.ts')
  const project={id:'proj',name:'test',path:'/sandbox/test',savedLayout:{tabs:[{}]}}
  const pane={id:'p',ptyId:8,shellName:'sh',aiProvider:'codex'}
  const leaf={type:'leaf',panes:[pane],activePaneId:'p'}
  const state={id:'proj',activeTabId:'a',tabs:[{id:'a',splitLayout:leaf}]}
  const live=[{id:'instance',paneId:'p',ptyId:8,pid:10}]
  assert.equal(remoteSessions(project,state,live)[0].tabId,'a')
  const empty={type:'leaf',panes:[],activePaneId:''}
  state.tabs[0].splitLayout=empty
  state.tabs.push({id:'b',splitLayout:{type:'split',children:[empty,leaf]}})
  const before=structuredClone(state)
  const [row]=remoteSessions(project,state,live)
  assert.deepEqual([row.id,row.tabId,row.split,row.agent],['instance','b',2,'codex'])
  assert.deepEqual(state,before)
  assert.equal(remoteSessions(project,state,[]).length,0)
  assert.equal(remoteSessions(project,state,[{...live[0],ptyId:9}]).length,0)
})
test('disconnect, pause and new instance invalidate previous credentials',async()=>{
  const s=new DesktopShare(3,42,'a',screen,createPtyWriteQueue(async()=>assert.fail('stale write')))
  s.toggle(true)
  await read(s)
  assert.ok(s.allow())
  const input={op:'input',grant:s.grant,event:1,data:'x'}
  s.disconnect()
  assert.equal((await read(s)).grant,null)
  assert.ok(s.allow())
  assert.equal((await s.handle(input)).error,'stale')
  s.toggle(false)
  assert.equal((await s.handle(input)).error,'hidden')
  const replacement=new DesktopShare(3,42,'a',screen,createPtyWriteQueue(async()=>{}))
  assert.notEqual(s.id,replacement.id)
  assert.equal(replacement.shared,false)
})
test('opt-in travel lease survives switching, rotates grants, desktop and pause revoke it',async()=>{
  const s=new DesktopShare(1,2,'a',screen,async()=>{})
  assert.equal(s.allowTravel(),false)
  s.toggle(true)
  assert.equal((await read(s)).grant,null)
  assert.ok(s.allowTravel())
  const initial=(await read(s)).grant
  assert.ok(initial)
  s.disconnect()
  assert.equal(s.grant,null)
  const next=(await read(s)).grant
  assert.ok(next && initial!==next)
  assert.equal((await s.handle({op:'input',data:'a',event:1,grant:initial})).error,'stale')
  s.local()
  assert.equal((await read(s)).grant,null)
  assert.equal(s.travel,false)
  s.toggle(false);s.toggle(true)
  assert.equal((await read(s)).grant,null)
})
