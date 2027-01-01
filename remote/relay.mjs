// Transient, bounded forwarding only. Room names and roles aren't credentials.
import {WebSocketServer} from 'ws'
export function attachRelay(server,origin,authorizePhone,authorizeDesktop){
 const rooms=new Map(), wss=new WebSocketServer({noServer:true,maxPayload:2097152,perMessageDeflate:false})
 server.on('upgrade',async(req,sock,head)=>{
   sock.on('error',()=>sock.destroy())
   const phone=req.headers.origin===origin
   const desktop=['tauri://localhost','http://tauri.localhost','https://tauri.localhost'].includes(req.headers.origin)
   if(req.url!=='/terminal/link'||(!phone&&!desktop)||wss.clients.size>=32)return sock.destroy()
   if(phone){
     try{if(!await authorizePhone(req))return sock.destroy()}catch{return sock.destroy()}
   }
   if(sock.destroyed)return
   wss.handleUpgrade(req,sock,head,s=>wss.emit('connection',s,phone?'phone':'mac'))
 })
 wss.on('connection',(s,role)=>{
   let room,name,last=Date.now(),start=last,count=0,bytes=0
   const other=role==='mac'?'phone':'mac'
   const timer=setInterval(()=>{if(Date.now()-last>(room?22000:6000))s.terminate()},4000)
   const ttl=setTimeout(()=>s.terminate(),8*3600*1000)
   s.on('error',()=>s.terminate())
   s.on('close',()=>{
     clearInterval(timer);clearTimeout(ttl)
     if(room?.[role]!==s)return
     delete room[role]
     if(room[other])room[other].send('left')
     else rooms.delete(name)
   })
   s.on('message',(data,binary)=>{
     last=Date.now()
     if(last-start>1000){start=last;bytes=count=0}
     if(++count>80||(bytes+=data.length)>6*1024*1024)return s.terminate()
     if(!room){
       if(binary||data.length>200)return s.terminate()
       let m;try{m=JSON.parse(data.toString())}catch{return s.terminate()}
       if(m?.role!==role||typeof m.room!=='string'||!/^[\w-]{32}$/.test(m.room))return s.terminate()
       if(role==='mac'&&!authorizeDesktop(m.auth))return s.close(1008)
       name=m.room
       room=rooms.get(name)||{}
       if(room[role])return s.close(1008)
       rooms.set(name,room);room[role]=s
       if(room[other]){room[other].send('joined');s.send('joined')}
       return
     }
     if(!binary){
       if(data.length===4&&data.toString()==='ping')return s.send('pong')
       return s.terminate()
     }
     const dest=room[other]
     if(dest?.readyState===1){
       if(dest.bufferedAmount>2097152)return dest.terminate()
       dest.send(data,{binary:true})
     }
   })
 })
 return wss
}
