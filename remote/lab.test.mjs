import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Duplex} from 'node:stream'
import {setTimeout as wait} from 'node:timers/promises'
import xterm from '@xterm/xterm'
import {startLab,clientAssets} from './lab.mjs'
import {remoteSessions} from '../src/utils/remoteSessions.ts'

test('standalone client builds without serving project files',async()=>{
  assert.deepEqual([...(await clientAssets()).keys()].sort(),['/','/client.css','/client.js'])
})

test('layout traversal only includes matching live bindings',()=>{
  const project={id:'x',name:'project',path:'/private/sandbox',savedLayout:{}}
  const panes=['codex','antigravity','grok',undefined].map((aiProvider,i)=>({id:'p'+i,ptyId:i,aiProvider}))
  const state={id:'x',tabs:[{id:'t',splitLayout:{type:'leaf',panes}}]}
  const live=panes.map(p=>({id:'instance'+p.id,ptyId:p.ptyId,paneId:p.id}))
  const rows=remoteSessions(project,state,live)
  assert.deepEqual(rows.map(p=>p.agent),['codex','antigravity','grok','shell'])
  assert.equal(rows[0].directory,'sandbox')
  assert.equal(remoteSessions(project,state,[]).length,0)
  assert.equal(remoteSessions(project,state,[{...live[0],paneId:'other'}]).length,0)
})

test('two authenticated clients on four real PTYs', {timeout:15000},async t=>{
  const lab=await startLab(new Map(),false)
  t.after(lab.close)
  // Run Node's actual HTTP parser and response writer on a private memory stream.
  const request=(key,body,origin=lab.origin)=>new Promise((resolve,reject)=>{
    const chunks=[]
    const socket=new Duplex({
      read(){},
      write(chunk,_encoding,done){chunks.push(chunk);done()},
    })
    socket.on('error',reject)
    socket.on('finish',()=>{
      const response=Buffer.concat(chunks).toString()
      const status=Number(response.split(' ')[1])
      const data=response.slice(response.indexOf('\r\n\r\n')+4)
      if(status===200) resolve(JSON.parse(data))
      else resolve(status)
      socket.destroy()
    })
    lab.server.emit('connection',socket)
    const payload=JSON.stringify(body)
    socket.push([
      'POST /rpc HTTP/1.1','Connection: close','Host: '+new URL(lab.origin).host,
      'Origin: '+origin,'Content-Type: application/json','Authorization: Bearer '+key,
      'Content-Length: '+Buffer.byteLength(payload),'',payload,
    ].join('\r\n'))
  })
  assert.equal(await request('unknown',{op:'list'}),403)
  assert.equal(await request(lab.codes.mac,{op:'pair'},'https://invalid.example'),403)
  const pair=async code=>{
    const {key}=await request(code,{op:'pair'})
    assert.equal(await request(code,{op:'pair'}),403)
    return (op,id,extra={})=>request(key,{op,id,...extra})
  }
  const mac=await pair(lab.codes.mac), phone=await pair(lab.codes.phone)
  assert.deepEqual(await phone('list'),[])
  const panes=await mac('list')
  assert.deepEqual(panes.map(p=>p.split),[1,2,3,4])
  assert.equal(new Set(panes.map(p=>p.pid)).size,4)
  async function readUntil(client,id,needle,after=0){
    for(let i=0;i<150;i++){
      const r=await client('read',id,{after})
      if(r.data?.includes(needle)) return r
      await wait(15)
    }
    assert.fail('missing '+needle)
  }
  for(const {id,pid,split} of panes){
    assert.equal((await phone('read',id)).error,'hidden')
    assert.equal((await phone('share',id,{role:'mac'})).error,'hidden')
    await mac('share',id)
    const first=await readUntil(phone,id,'就绪')
    assert.ok(first.data.includes('PID '+pid))
    assert.deepEqual([first.rows,first.cols],[24,80])
    const data='手机'+split+'\r'
    assert.equal((await phone('input',id,{data})).error,'readonly')
    await mac('allow',id)
    const {grant}=await phone('read',id)
    const send=event=>phone('input',id,{grant,event,data})
    assert.equal((await send(2)).error,'gap')
    const replies=await Promise.all([send(1),send(1)])
    assert.equal(replies.filter(r=>r.duplicate).length,1)
    const next=await readUntil(mac,id,'手机'+split,first.seq)
    assert.equal(next.data.trim(),'['+split+'/'+pid+'] 手机'+split)
    await mac('input',id,{data:'电脑'+split+'\r'})
    assert.equal((await send(2)).error,'readonly')
    const output=await readUntil(phone,id,'电脑'+split,next.seq)
    assert.ok(output.data.includes('/'+pid+']'))
    assert.equal((await phone('read',id,{after:output.seq})).data,'')
    await mac('input',id,{data:'/size\r'})
    await readUntil(phone,id,'24 80')
  }
  const {id}=panes[0]
  const terminal=new xterm.Terminal({cols:80,rows:24,disableStdin:true})
  t.after(()=>terminal.dispose())
  const render=frame=>new Promise(resolve=>terminal.write(frame.data,resolve))
  const initial=await phone('read',id)
  await render(initial)
  const title=terminal.buffer.active.getLine(0)
  assert.ok(title.translateToString(true).includes('就绪'))
  assert.equal(title.getCell(0).getFgColor(),6)
  await mac('input',id,{data:'/alt\r'})
  const alt=await readUntil(phone,id,'备用屏',initial.seq)
  await render(alt)
  assert.equal(terminal.buffer.active.type,'alternate')
  await mac('input',id,{data:'/back\r'})
  await render(await readUntil(phone,id,'1049l',alt.seq))
  assert.equal(terminal.buffer.active.type,'normal')
  await mac('input',id,{data:'local'})
  assert.equal((await mac('allow',id)).error,'local-input')
  await mac('input',id,{data:'\r'})
  await readUntil(phone,id,'local')
  await mac('allow',id)
  const partial=await phone('read',id)
  assert.equal((await phone('input',id,{data:'partial',grant:partial.grant,event:1})).ack,1)
  await mac('input',id,{data:'takeover\r'})
  const takeover=await readUntil(phone,id,'takeover',partial.seq)
  assert.ok(!takeover.data.includes('partial'))
  const start=await phone('read',id)
  await mac('input',id,{data:'/stream\r'})
  await readUntil(mac,id,'tick-5')
  const replay=await phone('read',id,{after:start.seq})
  assert.equal(replay.reset,false)
  assert.deepEqual(replay.data.match(/tick-\d/g),['tick-1','tick-2','tick-3','tick-4','tick-5'])
  await mac('allow',id)
  const {grant}=await phone('read',id)
  await wait(2050)
  assert.equal((await phone('read',id)).grant,null)
  await mac('allow',id)
  assert.equal((await phone('input',id,{grant,event:1,data:'old'})).error,'stale')
  await mac('input',id,{data:'/long\r'})
  const reset=await readUntil(phone,id,'END',replay.seq)
  assert.equal(reset.reset,true)
  assert.ok(Buffer.byteLength(reset.data)<=262144)
  await mac('allow',id)
  const activeGrant=(await phone('read',id)).grant
  assert.ok(activeGrant)
  await mac('readonly',id)
  assert.equal((await phone('input',id,{grant:activeGrant,event:1,data:'refused'})).error,'readonly')
  await mac('pause',id)
  assert.equal((await phone('read',id)).error,'hidden')
  assert.equal((await phone('list')).length,3)
  await mac('input',id,{data:'/exit\r'})
  for(let n=0;n<100 && (await mac('list')).length===4;n++) await wait(10)
  assert.equal((await phone('input',id,{grant,event:2,data:'late'})).error,'expired')
  assert.deepEqual((await mac('list')).map(p=>p.pid),panes.slice(1).map(p=>p.pid))
  await mac('unpair')
  assert.equal(await phone('list'),403)
  assert.ok((await mac('list')).every(p=>!p.shared))
})
