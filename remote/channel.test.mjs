import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {build} from 'esbuild'
import WS from 'ws'
import {attachRelay} from './relay.mjs'
const modules=await build({stdin:{contents:"export * from './remote/desktop';export * from './remote/channel';export * from './src/utils/desktopShare'",resolveDir:process.cwd()},bundle:true,write:false,format:'esm'})
const {hostLink,phoneLink,DesktopShare}=await import('data:text/javascript;base64,'+Buffer.from(modules.outputFiles[0].contents).toString('base64'))
async function until(predicate){for(let n=0;n<160;n++){if(predicate())return;await sleep(50)}assert.fail('condition timed out')}
test('real WebSocket relay, QR pairing, snapshot, authorization, reconnect, local handover',async t=>{
 const http=createServer();http.listen(0,'127.0.0.1');await once(http,'listening')
 const base='http://127.0.0.1:'+http.address().port
 let role='mac',phoneSocket
 const relay=attachRelay(http,base,async()=>true,()=>true)
 const logs=[]
 relay.on('connection',s=>s.on('message',b=>logs.push(b.toString())))
 const original=global.WebSocket
 const sockets=new Set()
 global.WebSocket=class extends WS{constructor(url){
   super(url,{origin:role==='mac'?'tauri://localhost':base})
   sockets.add(this)
   if(role==='phone')phoneSocket=this
 }}
 let desktop,phone
 t.after(()=>{desktop?.close();phone?.close();for(const s of sockets)s.terminate();relay.close();http.close();global.WebSocket=original})
 let writes=[]
 const pane=new DesktopShare(5,555,'pane',{cols:111,rows:22,snapshot:()=>'秘密内容ABCDEFGHIJ'},async(_,data,valid)=>{if(valid())writes.push(data)})
 const states=[]
 desktop=await hostLink(base,async q=>q.op==='list'?(pane.shared?[pane.id]:[]):pane.handle(q),s=>{states.push(s);if(s!=='connected')pane.disconnect()})
 await sleep(150)
 role='phone'
 phone=await phoneLink(base,desktop.url.split('#')[1],()=>{})
 await until(phone.connected)
 assert.deepEqual(await phone.rpc({op:'list'}),[])
 pane.toggle(true)
 const read=after=>phone.rpc({op:'read',id:pane.id,after})
 const frame=await read(0)
 assert.equal(frame.data,'秘密内容ABCDEFGHIJ')
 assert.equal(frame.grant,null)
 assert.ok(pane.allow())
 const {grant}=await read(frame.seq)
 const event={op:'input',id:pane.id,grant,event:1,data:'测试文字abcdefghij'}
 assert.equal((await phone.rpc(event)).ack,1)
 assert.ok((await phone.rpc(event)).duplicate)
 assert.equal(writes.length,1)
 await assert.rejects(phone.rpc({op:'allow',id:pane.id}),/rejected/)
 pane.local()
 await assert.rejects(phone.rpc({...event,event:2}),/readonly/)
 phoneSocket.terminate()
 await until(()=>!phone.connected())
 pane.output('未丢失的输出')
 await until(phone.connected)
 const again=await read(frame.seq)
 assert.equal(again.data,'未丢失的输出');assert.equal(again.grant,null)
 assert.ok(states.includes('disconnected'))
 assert.ok(pane.allowTravel())
 const before=await read(frame.seq)
 assert.ok(before.grant)
 const saved=structuredClone(phone.identity)
 assert.equal(saved.key.extractable,false)
 phone.close()
 await until(()=>states.at(-1)==='disconnected')
 await assert.rejects(phoneLink(base,{...saved,expires:0},()=>{}),/expired/)
 phone=await phoneLink(base,saved,()=>{})
 await until(phone.connected)
 assert.deepEqual(await phone.rpc({op:'list'}),[pane.id])
 const after=await read(0)
 assert.ok(after.grant);assert.notEqual(after.grant,before.grant)
 await assert.rejects(phone.rpc({...event,grant:before.grant}),/stale/)
 assert.equal(writes.length,1)
 pane.local()
 assert.equal((await read(0)).grant,null)
 assert.ok(!logs.join('').includes('ABCDEFGHIJ')&&!logs.join('').includes('abcdefghij'))
 assert.ok(!logs.join('').includes(desktop.url.split('.').at(-1)))
})
