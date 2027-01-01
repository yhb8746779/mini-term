import {build} from 'esbuild'
import {mkdir,writeFile,copyFile} from 'node:fs/promises'
const dir='.cache/remote-phone'
await mkdir(dir,{recursive:true})
await build({entryPoints:['remote/client.ts'],bundle:true,minify:true,outdir:dir,target:'safari16'})
await build({entryPoints:['remote/gateway.mjs'],bundle:true,minify:true,platform:'node',format:'cjs',outfile:dir+'/gateway.cjs',define:{'import.meta.url':'importUrl'},banner:{js:"const importUrl=require('node:url').pathToFileURL(__filename).href;"}})
await writeFile(dir+'/index.html','<!doctype html><html lang="zh"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#0a1017"><title>MiniTerm Remote</title><link rel="stylesheet" href="/terminal/client.css"><body><script src="/terminal/client.js"></script></body></html>')
await copyFile('remote/compose.yaml',dir+'/compose.yaml')
