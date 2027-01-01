import {channel,random} from './channel'
export async function startRemote(handler:(q:any)=>Promise<any>,onState:(state:string)=>void){
  const {invoke}=await import('@tauri-apps/api/core')
  const [base,device]=await invoke<[string,string]>('remote_relay_token')
  if(!device||new URL(base).origin!==base||!base.startsWith('https://'))throw Error('not enrolled')
  return hostLink(base,handler,onState,device)
}
export async function hostLink(base:string,handler:(q:any)=>Promise<any>,onState:(state:string)=>void,device=""){
  const room=random(), key=random(32)
  let connected=false, generation=0
  let max:ReturnType<typeof setTimeout>|undefined
  const wire=await channel(base,'mac',room,key,s=>{
    generation++
    if(s==='connected'&&!connected){
      connected=true
      max=setTimeout(close,8*3600000)
    }
    if(s==='closed')clearTimeout(max)
    onState(s)
  },async m=>{
    const q=m.req, g=generation
    if(m.kind!=='query'||!Number.isSafeInteger(m.n))return
    let value
    try{
      if(!q||!['list','read','input','files','projects','history','resume','new-shell','focus','rename'].includes(q.op)||JSON.stringify(q).length>8192)throw Error()
      if(q.op!=='list'&&q.op!=='projects'&&(typeof q.id!=='string'||!q.id))throw Error()
      if(q.op==='rename'&&(typeof q.title!=='string'||q.title.length>48||/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(q.title)))throw Error()
      if(q.op==='files'&&(typeof q.folder!=='string'||!Number.isSafeInteger(q.start)||q.start<0))throw Error()
      if(q.op==='read'&&(!Number.isSafeInteger(q.after)||q.after<0))throw Error()
      if(q.op==='input'&&(!Number.isSafeInteger(q.event)||q.event<1||typeof q.grant!=='string'||!q.grant||
          typeof q.data!=='string'||!q.data||new TextEncoder().encode(q.data).length>1024))throw Error()
      value=await handler({role:'phone',op:q.op,id:q.id,provider:q.provider,title:q.title,after:q.after,data:q.data,event:q.event,grant:q.grant,folder:q.folder,start:q.start})
    }catch{value={error:'rejected'}}
    if(g===generation)await wire.send({kind:'result',n:m.n,value})
  },device)
  const expiry=setTimeout(()=>{if(!connected)close()},300000)
  function close(){clearTimeout(expiry);clearTimeout(max);wire.close()}
  return {url:base+'/terminal/#'+room+'.'+key,close}
}
