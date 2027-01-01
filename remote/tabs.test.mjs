import test from 'node:test'
import assert from 'node:assert/strict'
import {boardShortcuts,groupByProject,tabLabels,activity,swipeStep} from './shellTabs.ts'
import {renameSharedPane,remoteSessions} from '../src/utils/remoteSessions.ts'
const panes=['antigravity','antigravity','codex','shell','shell','grok'].map((aiProvider,i)=>({
 id:'pane'+i,ptyId:i+1,shellName:'zsh',aiProvider,status:i?'idle':'ai-generating'}))
const live=panes.map((p,i)=>({id:'s'+i,paneId:p.id,ptyId:p.ptyId,pid:300+i}))
const group={type:'leaf',panes}
const rows=layout=>remoteSessions({id:'a',name:'shop',path:'/work/shop'},{id:'a',tabs:[{id:'t',splitLayout:layout}]},live)
test('group identical names by project ID, distinguish shells, activity and aliases',()=>{
 const r=rows(group)
 assert.equal(groupByProject([...r,{...r[0],projectId:'b'}]).size,2)
 assert.deepEqual(tabLabels(r,new Map()),['AGYR ①','AGYR ②','Codex','zsh ①','zsh ②','Grok'])
 assert.equal(tabLabels(r,new Map([['s0','订单']]))[0],'订单')
 assert.equal(activity(r[0])[0],'running')
 assert.equal(activity({...r[1],online:true})[0],'idle')
})
test('rename checks pane and process and survives split traversal',()=>{
 const tree={type:'split',children:[group]}
 assert.deepEqual(renameSharedPane(tree,'pane1',1,'bad'),tree)
 const r=rows(renameSharedPane(tree,'pane1',2,' 售后 '))
 assert.equal(r[1].shellTitle,'售后')
 assert.equal(r[1].shellIndex,2)
 assert.equal(r[0].shellTitle,'')
 assert.equal(panes[1].customTitle,undefined)
})
test('swipe skips taps and vertical gestures',()=>{
 assert.deepEqual([[88,0],[-90,12],[14,1],[80,69]].map(([x,y])=>swipeStep(x,y)),[-1,1,0,0])
})

import {isTerminalReply} from '../src/utils/terminalReply.ts'
test('focus notifications do not revoke phone input, actual typing still does',()=>{
 for(const msg of ['\x1b[I','\x1b[O','\x1b[12;12R','\x1b[?1;2c'])assert.ok(isTerminalReply(msg))
 for(const msg of ['输入','\r','\x03','\x1b[A','\x1b[Ihello','a\x1b[O'])assert.ok(!isTerminalReply(msg))
})

test('board links include only project, live pane ID and displayed label',()=>{
 const list=rows(group).slice(0,2).map(p=>({...p,grant:'private'}))
 assert.deepEqual(boardShortcuts([...list,{...list[0],projectId:''}],new Map()),[
  {mid:'a',id:'s0',label:'AGYR ①'},{mid:'a',id:'s1',label:'AGYR ②'}
 ])
})
