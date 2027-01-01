// Store a non-extractable CryptoKey, never the QR fragment, output, grants or keystrokes.
export type Pairing = {
  room:string; device:string; key:CryptoKey; expires:number; peer:string
}
const name='miniterm-remote-v1'
export function pairing(value?:Pairing|null):Promise<Pairing|undefined>{
  return new Promise((resolve,reject)=>{
    const open=indexedDB.open(name,1)
    open.onupgradeneeded=()=>open.result.createObjectStore('device')
    open.onerror=open.onblocked=()=>reject(Error('storage unavailable'))
    open.onsuccess=()=>{
      const db=open.result
      try {
        const tx=db.transaction('device','readwrite')
        const table=tx.objectStore('device')
        let result:Pairing|undefined
        tx.oncomplete=()=>resolve(result)
        tx.onabort=()=>reject(Error('storage failed'))
        if(value===null)table.clear()
        else if(value)table.put(value,'active')
        else {
          const req=table.get('active')
          req.onsuccess=()=>{
            const v=req.result
            if(v?.expires>Date.now() && v.key instanceof CryptoKey && !v.key.extractable &&
              v.key.algorithm.name==='AES-GCM' && [v.room,v.device,v.peer].every(s=>typeof s==='string'&&/^[\w-]{32}$/.test(s)))result=v
            else table.clear()
          }
        }
      }catch(e){reject(e)}finally{db.close()}
    }
  })
}
