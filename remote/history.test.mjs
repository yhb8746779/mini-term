import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'

test('history metadata excludes unrelated projects and symlink escapes',()=>{
 const script=`
from pathlib import Path
import sqlite3, tempfile
import sys
sys.path.insert(0,'src-tauri/src')
from remote_history import catalog
with tempfile.TemporaryDirectory() as tmp:
    home=Path(tmp)
    root=home/'demo'
    root.mkdir()
    (root/'dev').mkdir()
    (root/'out').symlink_to(home)
    (home/'.codex').mkdir()
    db=sqlite3.connect(home/'.codex/state_5.sqlite')
    db.execute('create table threads(id,cwd,title,updated_at,archived,source)')
    for cwd in [root/'dev',root/'out',home]:
        db.execute("insert into threads values(?,?,?,99,0,'cli')",('12341234-1234-1234-1234-123412341234',str(cwd),'password xxx'))
    db.commit()
    rows=catalog(root,home)
    assert len(rows)==1 and rows[0]['folder']=='dev' and 'xxx' not in rows[0]['title']
`
 const r=spawnSync('python3',['-IB','-c',script])
 assert.equal(r.status,0,r.stderr.toString())
})

test('paired lease, exact choice, single creation, desktop handover and revocation',async t=>{
 const result=await build({entryPoints:['src/utils/remoteHistory.ts'],bundle:true,format:'esm',write:false,plugins:[{
  name:'test-bindings',setup(b){
    b.onResolve({filter:/^(\.\.\/store|@tauri-apps\/api\/core)$/},a=>({path:a.path,namespace:'mock'}))
    b.onLoad({filter:/.*/,namespace:'mock'},()=>({contents:'export const {invoke,useAppStore,genId,persistConfig}=globalThis.fixture'}))
  }
 }]})
 const state={config:{projects:[{id:'p',path:'/demo',name:'demo'},{id:'q',path:'/other'}]},activeProjectId:'p',projectStates:new Map([['p',{tabs:[],activeTabId:''}]])}
 const record={sid:randomUUID(),title:'demo',agent:'Codex',cwd:'/demo'}
 let creates=0
 globalThis.window=globalThis
 globalThis.fixture={genId:randomUUID,useAppStore:{getState:()=>state,setState:s=>Object.assign(state,s)},invoke:async(op,args)=>{
   if(op==='remote_history'){assert.equal(args.projectId,'p');return [record]}
   assert.equal(op,'create_pty');assert.equal(args.cwd,record.cwd)
   if(args.args.length===1){assert.deepEqual(args,{shell:'/bin/zsh',args:['--login'],cwd:'/demo'});creates++;return 42}
   assert.equal(args.args.at(-1),record.sid)
   creates++;return 42
 }}
 const api=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
 const {DesktopShare}=await import('../src/utils/desktopShare.ts')
 t.after(()=>{api.endHistory();delete globalThis.fixture;delete globalThis.window})
 let pane
 const request=(op,id)=>api.historyRequest(op,id,()=>true,async (pty,paneId)=>{
   assert.equal(pty,42)
   return pane??=new DesktopShare(42,321,paneId,{cols:80,rows:24,snapshot:()=>''},async()=>{})
 })
 assert.equal((await request('projects')).error,'disabled')
 api.permitHistory(true)
 const projects=await request('projects')
 assert.equal(projects.length,1)
 const ticket=projects[0].ticket
 assert.ok(ticket)
 assert.equal((await request('new-shell','p')).error,'missing')
 assert.equal((await request('new-shell','/other')).error,'missing')
 assert.equal((await request('new-shell',ticket)).id,pane.id)
 assert.equal((await request('new-shell',ticket)).error,'missing')
 assert.equal(creates,1)
 assert.equal(state.projectStates.get('p').tabs.length,1)
 assert.ok(pane.shared&&pane.travel)
 const stale=(await request('projects'))[0].ticket
 api.endHistory()
 assert.equal((await request('new-shell',stale)).error,'disabled')
 assert.equal(pane.shared,false)
 api.permitHistory(true)
 assert.equal((await request('new-shell',stale)).error,'missing')
 pane=undefined
 creates=0
 assert.equal((await request('history','q')).error,'missing')
 const [row]=await request('history','p')
 assert.equal((await request('resume',record.sid)).error,'missing')
 const launch=await request('resume',row.id)
 assert.equal(launch.id,pane.id)
 assert.ok(pane.shared&&pane.travel)
 assert.equal((await request('resume',row.id)).id,launch.id)
 assert.equal(creates,1)
 pane.local()
 assert.ok(!pane.travel)
 api.endHistory()
 assert.equal(pane.shared,false)
 assert.equal((await request('resume',row.id)).error,'disabled')
 api.permitHistory(true,true)
 const extra=new DesktopShare(100,322,'extra',{cols:80,rows:24,snapshot:()=>''},async()=>{})
 api.syncLive('q','/other',extra)
 assert.ok(!extra.shared)
 api.syncLive('p','/demo',extra)
 assert.ok(extra.shared&&extra.travel)
 extra.local()
 api.syncLive('p','/demo',extra)
 assert.ok(!extra.travel)
 extra.toggle(false)
 api.syncLive('p','/demo',extra)
 assert.ok(!extra.shared)
 const fresh=new DesktopShare(101,323,'new',{cols:80,rows:24,snapshot:()=>''},async()=>{})
 api.syncLive('p','/demo',fresh)
 assert.ok(fresh.shared&&fresh.travel)
 api.endHistory()
 assert.ok(!fresh.shared)
 assert.equal(api.historyStatus(),null)
 api.permitHistory(false,true)
 assert.deepEqual(api.historyStatus(),{currentScope:false,mirror:true,count:2,minutes:480})
 assert.equal((await request('projects')).length,2)
 api.syncLive('p','/demo',fresh)
 api.syncLive('q','/other',extra)
 assert.ok(extra.shared&&!extra.travel,"recent local input retains control")
 assert.ok(fresh.shared&&fresh.travel)
 fresh.revoke()
 assert.equal(api.restoreInput('p','/unknown',fresh),false)
 assert.equal(api.restoreInput('p','/demo',fresh),true)
 api.endHistory()
 assert.equal(api.restoreInput('p','/demo',fresh),false)
 assert.ok(!extra.shared&&!fresh.shared)
})

test('two synced ERP shells recover independently after local typing and respect manual revoke',async()=>{
 const {DesktopShare}=await import('../src/utils/desktopShare.ts')
 const make=id=>new DesktopShare(id,id,'shell'+id,{cols:80,rows:24,snapshot:()=>''},async()=>{})
 const [a,b]=[make(1),make(2)]
 const read=s=>s.handle({op:'read',after:0})
 const until=Date.now()+10000
 for(const s of [a,b]){s.toggle(true);s.allowTravel(until,true)}
 const first=await read(a),second=await read(b)
 assert.ok(first.grant&&second.grant)
 b.local()
 assert.equal((await read(a)).grant,first.grant)
 assert.equal((await read(b)).waitingForLocal,true)
 assert.equal((await read(b)).grant,null)
 await new Promise(resolve=>setTimeout(resolve,1250))
 const next=await read(b)
 assert.ok(next.grant&&next.grant!==second.grant)
 assert.equal((await b.handle({op:'input',grant:second.grant,event:1,data:'x'})).error,'stale')
 assert.equal((await b.handle({op:'input',grant:next.grant,event:1,data:'x'})).ack,1)
 b.disconnect()
 assert.ok((await read(b)).grant)
 b.revoke()
 assert.equal((await read(b)).grant,null)
 a.local()
 a.toggle(false)
 assert.equal((await read(a)).error,'hidden')
 const expired=make(3)
 expired.toggle(true)
 expired.allowTravel(Date.now()-1,true)
 assert.equal((await read(expired)).grant,null)
})

test('default remote input lasts eight hours without extending on reconnect',async t=>{
 const {DesktopShare}=await import('../src/utils/desktopShare.ts')
 const s=new DesktopShare(1,1,'erp',{cols:80,rows:24,snapshot:()=>''},async()=>{})
 const start=Date.now()
 t.mock.timers.enable({apis:['Date'],now:start})
 s.toggle(true)
 s.allowTravel(Infinity,true)
 t.mock.timers.tick(8*3600000-1)
 s.disconnect()
 assert.ok((await s.handle({op:'read'})).grant)
 t.mock.timers.tick(1)
 assert.equal((await s.handle({op:'read'})).grant,null)
})

test('board import follows all-project grants, keeps selected scope and limits launcher arguments',async t=>{
 const bundle=await build({entryPoints:['src/utils/remoteHistory.ts'],bundle:true,format:'esm',write:false,plugins:[{
  name:'mobile-fixture',setup(b){
   b.onResolve({filter:/^(\.\.\/store|@tauri-apps\/api\/core)$/},()=>({path:'mock',namespace:'mock'}))
   b.onLoad({filter:/.*/,namespace:'mock'},()=>({contents:'export const {invoke,useAppStore,genId,persistConfig}=globalThis.mobileFixture'}))
  }
 }]})
 const state={activeProjectId:'p',config:{projects:[{id:'p',path:'/original'}]},projectStates:new Map(),
  addProject(p){this.config.projects.push(p);this.projectStates.set(p.id,{tabs:[],activeTabId:''})}}
 let records=[['abc','酒店','/work/jiudian']],saved=0
 const launches=[]
 globalThis.window=globalThis
 globalThis.mobileFixture={useAppStore:{getState:()=>state,setState:s=>Object.assign(state,s)},genId:randomUUID,persistConfig:()=>saved++,
  invoke:async (op,args)=>{
   if(op==='remote_project_inbox')return records
   assert.equal(op,'create_pty')
   launches.push(args)
   return launches.length
  }}
 const api=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
 t.after(()=>{api.endHistory();delete globalThis.window;delete globalThis.mobileFixture})
 const request=(op,id,provider)=>api.historyRequest(op,id,()=>true,async()=>({id:'started',toggle(){},allowTravel(){}}),provider)
 api.permitHistory(true,true)
 await api.importMobileProjects()
 assert.equal((await request('projects')).length,1)
 api.permitHistory(false,true)
 records=[['def','第二个','/work/new']]
 await api.importMobileProjects()
 await api.importMobileProjects()
 assert.equal(saved,3)
 assert.equal(state.config.projects.length,3)
 assert.ok(api.mirroring('mobile-def','/work/new'))
 for(const provider of ['Codex','AGYR','Grok','zsh']){
  const item=(await request('projects')).find(x=>x.id==='mobile-def')
  assert.equal((await request('new-shell',item.ticket,'arbitrary')).error,'invalid')
  assert.equal((await request('new-shell',item.ticket,provider)).id,'started')
  const launch=launches.at(-1)
  assert.equal(launch.cwd,'/work/new')
  assert.equal(launch.shell,'/bin/zsh')
  if(provider==='zsh')assert.deepEqual(launch.args,['--login'])
  else assert.ok(launch.args.at(-1).includes(({Codex:'/codex',AGYR:'/agy',Grok:'/grok'})[provider]))
  assert.equal((await request('new-shell',item.ticket,provider)).error,'missing')
 }
})
