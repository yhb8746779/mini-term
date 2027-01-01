// Loopback test adapter. Never proxy this server or use it with actual user shells.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { remoteSessions } from '../src/utils/remoteSessions.ts'

const secret = () => randomBytes(32).toString('base64url')
const project = { id: 'lab', name: 'MiniTerm Lab', path: '/lab/sandbox' }
const leaf = n => ({
  type: 'leaf', activePaneId: 'pane-' + n,
  panes: [{ id: 'pane-' + n, ptyId: n, shellName: 'sh', status: 'idle' }],
})
const state = {
  id: project.id, activeTabId: 'demo',
  tabs: [{ id: 'demo', customTitle: '共享测试', splitLayout: {
    type: 'split', direction: 'vertical', sizes: [50,50],
    children: [1,3].map(n => ({
      type: 'split', direction: 'horizontal', sizes: [50,50], children: [leaf(n),leaf(n+1)],
    })),
  } }],
}

export async function startLab(assets = new Map(), listen = true) {
  const cwd = mkdtempSync(join(tmpdir(), 'mini-remote-'))
  const child = spawn(resolve('src-tauri/target/debug/examples/remote_lab'), [], {
    cwd, env: { HOME: cwd, PATH: '/usr/bin:/bin' }, stdio: ['pipe','pipe','inherit'],
  })
  const pending = []
  const lines = createInterface({input:child.stdout})
  lines.on('line', line => pending.shift()?.(JSON.parse(line)))
  const rpc = q => new Promise(done => {
    if (child.exitCode !== null || !child.stdin.writable || pending.length >= 12)
      return done({error:'busy'})
    pending.push(done)
    child.stdin.write(JSON.stringify(q)+'\n')
  })
  const codes = new Map(['mac','phone'].map(role => [secret(),role]))
  const sessions = new Map()
  const until = Date.now()+15*60_000
  const server = createServer(async (req,res) => {
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
    res.setHeader('Referrer-Policy','no-referrer')
    const fail = () => {res.writeHead(403); res.end('{}')}
    if (req.headers.host !== host) return fail()
    const asset = assets.get(req.url)
    if (req.method === 'GET' && asset) {
      res.setHeader('Content-Type',asset.type)
      return res.end(asset.data)
    }
    if (req.method !== 'POST' || req.url !== '/rpc' || req.headers.origin !== origin ||
        req.headers['content-type'] !== 'application/json' || Date.now() >= until) return fail()
    const token=req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1]
    if (!codes.has(token) && !sessions.has(token)) return fail()
    try {
      let raw=''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        raw+=chunk
        if(raw.length>8192) return fail()
      }
      if (Date.now() >= until || req.aborted) return fail()
      const q=JSON.parse(raw)
      res.setHeader('Content-Type','application/json')
      if (q.op==='pair' && codes.has(token)) {
        const role=codes.get(token)
        codes.delete(token)
        const key=secret()
        sessions.set(key,role)
        return res.end(JSON.stringify({role,key}))
      }
      const role=sessions.get(token)
      if (!role) return fail()
      if (role==='mac' && q.op==='unpair') {
        for (const entries of [sessions,codes]) {
          for (const [k,v] of entries) if(v==='phone') entries.delete(k)
        }
      }
      let result=await rpc({...q,role})
      if (Array.isArray(result)) result=remoteSessions(project,state,result)
      res.end(JSON.stringify(result))
    } catch { fail() }
  })
  const closed=new Promise(done=>child.once('close',done))
  child.on('close',()=>{
    for (const done of pending.splice(0)) done({error:'closed'})
    server.close()
    rmdirSync(cwd)
  })
  child.stdin.on('error',()=>child.kill())
  await once(child,'spawn')
  if (listen) {
    try {
      server.listen(0,'127.0.0.1')
      await once(server,'listening')
    } catch (error) {
      child.stdin.end()
      await closed
      throw error
    }
  }
  const host='127.0.0.1:'+(server.address()?.port ?? 0)
  const origin='http://'+host
  return {origin, server, codes:Object.fromEntries([...codes].map(([k,v])=>[v,k])),
    close:async()=>{server.close(); child.stdin.end(); await closed}}
}

export async function clientAssets() {
  const bundle=await build({entryPoints:['remote/client.ts'],bundle:true,write:false,outdir:'dist'})
  const assets=new Map([['/',{type:'text/html; charset=utf-8',data:
    '<!doctype html><html lang="zh"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>MiniTerm Remote · Lab</title><link rel="stylesheet" href="/client.css"><body><script src="/client.js"></script></body></html>'}]])
  for(const file of bundle.outputFiles) assets.set('/'+file.path.split('/').pop(),{
    type:file.path.endsWith('.js')?'text/javascript':'text/css',data:file.contents})
  return assets
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const lab=await startLab(await clientAssets())
  for (const [role,code] of Object.entries(lab.codes)) console.log(role,lab.origin+'/#'+code)
  process.once('SIGINT',lab.close)
  process.once('SIGTERM',lab.close)
  setTimeout(lab.close,15*60_000).unref()
}
