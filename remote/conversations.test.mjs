import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const {outputFiles}=await build({entryPoints:['remote/conversations.ts'],bundle:true,write:false,format:'esm'})
const {conversations}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
class Element {
  children=[]
  value=''
  append(child){this.children.push(child)}
  replaceChildren(){this.children=[]}
  setAttribute(name,val){this[name]=val}
  after(){}
  showModal(){this.open=true}
  close(){this.open=false;this.onclose()}
}
const settle=()=>new Promise(resolve=>setImmediate(resolve))
test('six live ERP shells, idle project search and new shell after permission changes',async t=>{
  globalThis.document={body:new Element(),createElement:()=>new Element()}
  t.after(()=>delete globalThis.document)
  const projects=Array.from({length:209},(_,i)=>({id:String(i),name:i?'项目'+i:'ERP',folder:'folder'+i,ticket:'ticket'+i}))
  const live=Array.from({length:6},(_,i)=>({id:'s'+i,projectId:'0',project:'ERP',directory:'folder0',agent:'shell',pid:i}))
  const trigger=new Element(),selected=[]
  let allowed=false
  const calls=[]
  const update=conversations(trigger,async(op,id)=>{
    calls.push([op,id])
    if(!allowed)throw Error('disabled')
    if(op==='projects')return projects
    if(op==='history')return []
    return {id:'created'}
  },(...args)=>selected.push(args),new Map(),new Map())
  const [modal]=document.body.children
  const [,tabs,search,,note,list]=modal.children
  update(live,'s0')
  trigger.onclick()
  await settle()
  assert.match(note.textContent,/尚未授权/)
  assert.equal(list.children.length,1)
  allowed=true
  update(live.map(p=>({...p,sync:true})),'s0')
  await settle()
  await settle()
  assert.equal(tabs.children[0].textContent,'项目 (209)')
  assert.equal(list.children.length,1+208*2)
  assert.match(list.children[0].children[1].textContent,/6 个终端/)
  search.value='folder208'
  search.oninput()
  assert.equal(list.children.length,2)
  list.children[1].children[1].onclick()
  await settle()
  assert.deepEqual(calls.at(-1),['history','208'])
  tabs.children[0].onclick()
  await settle()
  list.children.at(-1).children[0].onclick()
  assert.equal(calls.at(-1)[0],'projects')
  await list.children[0].onclick()
  assert.deepEqual(calls.at(-1),['new-shell','ticket208'])
  assert.deepEqual(selected,[['created',true]])
})

test('board link uses exact project ID and remembered shell, idle projects require explicit launch',async t=>{
 const route={mid:'erp2',folder:'same',agent:'AGYR',last:'right',time:Date.now()}
 globalThis.sessionStorage={getItem:k=>k==='mini-project-target'?JSON.stringify(route):null,removeItem(){}}
 t.after(()=>{delete globalThis.sessionStorage;delete globalThis.document})
 const picked=[],calls=[]
 const rpc=async(op,id,extra)=>{
   calls.push([op,id,extra])
   if(op==='projects')return [{id:'erp2',name:'B',folder:'same',ticket:'single',providers:['zsh','AGYR']}]
   return {id:'new'}
 }
 const setup=()=>{
   globalThis.document={body:new Element(),createElement:()=>new Element()}
   return conversations(new Element(),rpc,id=>picked.push(id),new Map(),new Map())
 }
 const wrong={id:'other',projectId:'erp1',project:'A',directory:'same',agent:'shell'}
 setup()([wrong,{...wrong,projectId:'erp2',id:'first'},{...wrong,projectId:'erp2',id:'right'}],'other')
 await settle()
 assert.deepEqual(picked,['right'])
 assert.equal(calls.length,0)
 setup()([wrong],'other')
 await settle()
 assert.equal(calls.length,1)
 const list=document.body.children[0].children.at(-1)
 await list.children[0].onclick()
 assert.deepEqual(calls.at(-1),['new-shell','single',{provider:'AGYR'}])
 assert.deepEqual(picked,['right','new'])

 const live=[wrong,...['first','right'].map(id=>({...wrong,projectId:'erp2',id}))]
 route.pane='first'
 setup()(live,'other')
 await settle()
 assert.deepEqual(picked,['right','new','first'])
 route.pane='other'
 setup()(live,'other')
 await settle()
 const modal=document.body.children[0]
 assert.equal(modal.open,true)
 assert.match(modal.children.at(-2).textContent,/已关闭/)
 assert.deepEqual(picked,['right','new','first'])
})
