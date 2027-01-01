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
