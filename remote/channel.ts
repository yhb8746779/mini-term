import type {Pairing} from './pairing'
// One independent link per explicit share. Only the random room name goes to the
// relay. The fragment key stays on the two devices. A new challenge is required
// on every reconnect. Never store or replay terminal input.
const encoder=new TextEncoder(), decoder=new TextDecoder('utf-8',{fatal:true})
export function random(n=24){
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n))))
    .replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
}
async function importSecret(secret:string) {
  if(!/^[A-Za-z0-9_-]{43}$/.test(secret))throw Error('invalid link')
  const raw=Uint8Array.from(atob(secret.replace(/-/g,'+').replace(/_/g,'/')+'='),x=>x.charCodeAt(0))
  return crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt','decrypt'])
}
type Role='mac'|'phone'
type Message={kind:string; nonce?:string; peer?:string; n?:number; req?:any; value?:any}
export async function channel(base:string,role:Role,room:string,secret:string|CryptoKey,
  state:(s:string)=>void,receive:(msg:Message)=>Promise<void>,auth="",identity?:Pairing){
  if(!/^[\w-]{32}$/.test(room))throw Error('invalid room')
  const key=typeof secret==='string'?await importSecret(secret):secret
  const endpoint=new URL('/terminal/link',base)
  if(endpoint.protocol!=='https:' && endpoint.hostname!=='127.0.0.1')throw Error('HTTPS required')
  endpoint.protocol=endpoint.protocol==='https:'?'wss:':'ws:'
  const other=role==='mac'?'phone':'mac'
  const aad=(r:Role)=>encoder.encode('miniterm-v1/'+room+'/'+r)
  const device=identity?.device??random()
  let socket:WebSocket|undefined,closed=false,paired=identity?.peer??'',ready=false,epoch=0,last=0
  let challenge='',remote='',tx=0,rx=0,lastConnect=0,retry=500
  let queue=Promise.resolve(),out=Promise.resolve()
  function send(m:Message,control=false){
    const s=socket,generation=epoch
    if(!s||s.readyState!==1||(!control&&!ready))return Promise.reject(Error('offline'))
    const packet=encoder.encode(JSON.stringify({...m,seq:++tx,device,to:remote,from:challenge}))
    const work=out.then(async()=>{
      const iv=crypto.getRandomValues(new Uint8Array(12))
      const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(role)},key,packet)
      if(generation!==epoch||s!==socket||s.readyState!==1||s.bufferedAmount>2_000_000)throw Error('disconnected')
      const bytes=new Uint8Array(12+data.byteLength);bytes.set(iv);bytes.set(new Uint8Array(data),12)
      s.send(bytes)
    })
    out=work.catch(()=>{if(generation===epoch)s.close()})
    return work
  }
  function reset(){
    epoch++;ready=false;challenge=random();remote='';tx=rx=0
    state(paired?'disconnected':'waiting')
  }
  function connect(){
    if(closed)return
    const s=socket=new WebSocket(endpoint)
    last=performance.now()
    s.binaryType='arraybuffer'
    s.onopen=()=>{if(s!==socket||closed)return s.close();s.send(JSON.stringify({role,room,auth}));last=performance.now()}
    s.onmessage=e=>{
      if(s!==socket||closed)return
      if(typeof e.data==='string'){
        if(e.data==='left'||e.data==='joined'){
          reset();last=performance.now()
          if(role==='mac'&&e.data==='joined')void send({kind:'hello'},true).catch(()=>{})
        }else if(e.data==='pong')last=performance.now()
        else if(e.data==='login'){state('login');closed=true;s.close()}
        return
      }
      const generation=epoch
      queue=queue.then(async()=>{
        if(generation!==epoch||s!==socket||closed)return
        const bytes=new Uint8Array(e.data)
        const raw=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12),additionalData:aad(other)},key,bytes.slice(12))
        if(generation!==epoch||s!==socket||closed)return
        const m=JSON.parse(decoder.decode(raw))
        if(typeof m.device!=='string'||typeof m.from!=='string'||!m.from||m.seq!==rx+1)throw Error('sequence')
        if(paired&&paired!==m.device)throw Error('already paired')
        if(!remote){
          if(role==='phone'&&m.kind==='hello'&&!m.to){
            remote=m.from;rx=m.seq;await send({kind:'proof'},true);return
          }
          if(role!=='mac'||m.kind!=='proof'||m.to!==challenge)throw Error('pair')
          remote=m.from
        }
        if(m.to!==challenge||m.from!==remote)throw Error('expired')
        rx=m.seq;last=performance.now()
        if(!ready){
          if(role==='mac'&&m.kind==='proof')await send({kind:'ok'},true)
          else if(role!=='phone'||m.kind!=='ok')throw Error('pair')
          if(generation!==epoch||closed)return
          paired=m.device;if(identity)identity.peer=paired;ready=true;retry=500;state('connected');return
        }
        await receive(m)
      }).catch(()=>{if(s===socket&&generation===epoch)s.close()})
    }
    s.onclose=()=>{
      if(closed||s!==socket)return
      reset();lastConnect=Date.now()+retry;retry=Math.min(6000,retry*2)
    }
    s.onerror=()=>s.close()
  }
  reset();connect()
  function wake(){
    if(closed)return
    if(!socket||socket.readyState>=2||performance.now()-last>12000){
      const old=socket;socket=undefined;reset();old?.close();connect()
    }else if(socket.readyState===1)socket.send("ping")
  }
  const timer=setInterval(()=>{
    if(closed)return
    if(socket?.readyState===3&&Date.now()>=lastConnect)connect()
    else if(socket?.readyState===0&&performance.now()-last>15000)wake()
    else if(socket?.readyState===1){
      if(performance.now()-last>12000)socket.close()
      else socket.send('ping')
    }
  },3000)
  return {wake,send:(m:Message)=>send(m),connected:()=>ready,
    close(){clearInterval(timer);closed=true;ready=false;epoch++;socket?.close();state('closed')}}
}
export async function phoneLink(base:string,code:string|Pairing,state:(s:string)=>void){
  const identity=typeof code==='string'?await newPairing(code):code
  if(identity.expires<=Date.now())throw Error('expired')
  const {room,key:secret}=identity
  type Pending={resolve:(v:any)=>void;reject:(e:Error)=>void;timer:number}
  const pending=new Map<number,Pending>()
  let id=0
  const wire=await channel(base,'phone',room,secret,s=>{
    if(s!=='connected'){
      for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('offline'))}
      pending.clear()
    }
    state(s)
  },async m=>{
    if(m.kind!=='result'||!m.n)return
    const p=pending.get(m.n)
    if(!p)return
    pending.delete(m.n);clearTimeout(p.timer)
    if(m.value?.error)p.reject(Error(m.value.error))
    else p.resolve(m.value)
  },'',identity)
  return {identity,wake:wire.wake,close:wire.close,connected:wire.connected,rpc:<T>(req:object)=>new Promise<T>((resolve,reject)=>{
    if(!wire.connected()||pending.size>8)return reject(Error('offline'))
    const n=++id
    const timer=globalThis.setTimeout(()=>{pending.delete(n);reject(Error('timeout'))},5000)
    pending.set(n,{resolve,reject,timer:Number(timer)})
    wire.send({kind:'query',n,req}).catch(e=>{clearTimeout(timer);pending.delete(n);reject(e)})
  })}
}

export async function newPairing(code:string):Promise<Pairing>{
  if(!/^[\w-]{32}\.[\w-]{43}$/.test(code))throw Error('invalid link')
  const [room,secret]=code.split('.')
  return {room,key:await importSecret(secret),device:random(),expires:Date.now()+8*3600000,peer:''}
}
