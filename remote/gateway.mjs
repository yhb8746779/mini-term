import {timingSafeEqual} from 'node:crypto'
const device=readFileSync('/run/secrets/relay-device')
import http from 'node:http'
import {readFileSync} from 'node:fs'
import {attachRelay} from './relay.mjs'
const origin=process.env.RELAY_ORIGIN
if(!origin||!origin.startsWith('https://')||new URL(origin).origin!==origin)throw Error('Invalid RELAY_ORIGIN')
const assets=new Map(['index.html','client.js','client.css'].map(f=>[f,readFileSync(new URL(f,import.meta.url))]))
const server=http.createServer((req,res)=>{
 const f=req.url==='/terminal/'?'index.html':req.url?.slice(10)
 if(!req.url.startsWith('/terminal/')||!assets.has(f)||!['GET','HEAD'].includes(req.method)){res.writeHead(404);return res.end()}
 res.writeHead(200,{'Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' wss://"+new URL(origin).host+"; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Type':f.endsWith('js')?'text/javascript':f.endsWith('css')?'text/css':'text/html; charset=utf-8'})
 res.end(assets.get(f))
})
attachRelay(server,origin,async req=>{
 const cookie=req.headers.cookie?.match(/(?:^|;\s*)__Host-hub=[a-f0-9]{64}(?=;|$)/)?.[0].replace(/^;\s*/,'')
 if(!cookie)return false
 const r=await fetch('http://127.0.0.1:21881/projects',{method:'POST',headers:{cookie,origin,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(4000)})
 await r.body?.cancel()
 return r.ok
},token=>typeof token==='string'&&Buffer.byteLength(token)===device.length&&timingSafeEqual(Buffer.from(token),device))
server.listen(21882,'127.0.0.1')
