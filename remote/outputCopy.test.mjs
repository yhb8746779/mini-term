import test from 'node:test'
import assert from 'node:assert/strict'
import xterm from '@xterm/xterm'
import {outputText,copyPanel} from './outputCopy.ts'

test('terminal copy excludes ANSI formatting, joins wrapped lines and preserves code indentation',async()=>{
 const term=new xterm.Terminal({cols:12,rows:5})
 await new Promise(ok=>term.write('\x1b[32m这是回复\x1b[0m\r\n  const answer = 42\r\n\r\n结束',ok))
 assert.equal(outputText(term.buffer.active,Infinity),'这是回复\n  const answer = 42\n\n结束')
 term.dispose()
})
test('copy a frozen range or all; leave selection for native copy when clipboard is denied',async t=>{
 class Element{
  children=[]
  setAttribute(){}
  append(...a){this.children.push(...a)}
  showModal(){this.open=true}
  close(){this.open=false;this.onclose()}
  focus(){}
  setSelectionRange(a,b){this.selectionStart=a;this.selectionEnd=b}
  remove(){}
 }
 const writes=[]
 globalThis.document={createElement:()=>new Element(),body:new Element(),execCommand:()=>false}
 const original=Object.getOwnPropertyDescriptor(navigator,'clipboard')
 Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async v=>writes.push(v)}})
 t.after(()=>{delete globalThis.document;if(original)Object.defineProperty(navigator,'clipboard',original);else delete navigator.clipboard})
 const panel=copyPanel()
 panel.open('第一行\n第二行')
 const [dialog]=document.body.children
 const [,note,area,actions]=dialog.children
 area.setSelectionRange(4,7)
 const [part,all]=actions.children
 await part.onclick();await all.onclick()
 assert.deepEqual(writes,['第二行','第一行\n第二行'])
 navigator.clipboard.writeText=async()=>{throw Error('denied')}
 all.onclick()
 await new Promise(ok=>setImmediate(ok))
 assert.match(note.textContent,/长按/)
 assert.equal(area.selectionEnd,7)
 panel.dispose()
 assert.equal(area.value,'')
})

import {directSelection} from './outputCopy.ts'
test('long press protects the reply before selection begins and resumes after deselection',t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 globalThis.document=new EventTarget()
 const output=new EventTarget()
 const node={}
 output.contains=n=>n===node
 let selection=null
 globalThis.window={getSelection:()=>selection}
 t.after(()=>{delete globalThis.window;delete globalThis.document})
 let refreshes=0
 const handle=directSelection(output,()=>refreshes++)
 output.dispatchEvent(new Event('touchstart'))
 assert.ok(handle.held())
 output.dispatchEvent(new Event('touchend'))
 selection={isCollapsed:false,anchorNode:node,focusNode:node,toString:()=>'部分回答'}
 t.mock.timers.tick(300)
 assert.equal(refreshes,0)
 assert.ok(handle.held())
 selection=null
 document.dispatchEvent(new Event('selectionchange'))
 assert.equal(handle.held(),false)
 assert.equal(refreshes,1)
 handle.dispose()
 document.dispatchEvent(new Event('selectionchange'))
 assert.equal(refreshes,1)
})

import {selectedText} from './outputCopy.ts'
test('read-only mobile response uses native text range even with a collapsed page selection',t=>{
 globalThis.document=new EventTarget()
 const field=Object.assign(new EventTarget(),{tagName:'TEXTAREA',value:'前文\n需要复制的回答\n后文',selectionStart:3,selectionEnd:10})
 t.after(()=>delete globalThis.document)
 let refreshed=0
 const selection=directSelection(field,()=>refreshed++)
 assert.equal(selectedText(field),'需要复制的回答')
 assert.equal(selection.held(),true)
 field.dispatchEvent(new Event('selectionchange'))
 assert.equal(refreshed,0)
 field.selectionStart=field.selectionEnd
 field.dispatchEvent(new Event('selectionchange'))
 assert.equal(refreshed,1)
 selection.dispose()
})
