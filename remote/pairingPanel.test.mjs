import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

test('one Mac click begins pairing, first connection grants all projects once, reconnect cannot renew',async t=>{
 const grants=[]
 let state,qr=0
 globalThis.panelFixture={
   startRemote:async(_,cb)=>{state=cb;return {url:'fixture',close(){}}},
   permitHistory:(current,sync)=>{grants.push([current,sync]);return true},
   makeQR:async()=>{qr++;return 'image'}
 }
 globalThis.window={addEventListener(){}}
 t.after(()=>{delete globalThis.panelFixture;delete globalThis.window})
 const bundle=await build({entryPoints:['src/RemotePanel.tsx'],bundle:true,write:false,format:'esm',jsx:'automatic',plugins:[{
  name:'panel-fixture',setup(b){
   b.onResolve({filter:/.*/},a=>a.kind==='entry-point'?undefined:{path:a.path,namespace:'fake'})
   b.onLoad({filter:/.*/,namespace:'fake'},()=>({contents:`
    export const {startRemote,permitHistory,makeQR}=globalThis.panelFixture
    export default {toDataURL:makeQR}
    const noop=()=>{}
    export const jsx=(type,props)=>({type,props}),jsxs=jsx,Fragment='fragment'
    export const useState=v=>[v,noop],useRef=noop,useEffect=noop,listen=noop
    export const attachRemoteTap=noop,getCachedTerminal=noop,invoke=noop,writeText=noop,SerializeAddon=noop
    export const importMobileProjects=noop,restoreInput=noop,syncLive=noop,mirroring=noop,endHistory=noop,historyStatus=noop,historyRequest=noop
    export const useAppStore=noop,saveLayoutToConfig=noop,collectTerminalPanes=noop,remoteSessions=noop,renameSharedPane=noop,DesktopShare=noop
   `}))
  }
 }]})
 const {RemotePanel}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
 RemotePanel().props.children[0].props.onClick()
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(qr,1)
 assert.equal(grants.length,0)
 state('connected')
 state('disconnected')
 state('connected')
 assert.deepEqual(grants,[[false,true]])
})
