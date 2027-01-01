type Page={entries:[string,boolean][];more:boolean;root:string}
export function quotePath(s:string){
  return "'"+s.replace(/'/g,"'\\''")+"'"
}
export function createPicker(parent:HTMLElement,draft:HTMLTextAreaElement,read:(path:string,offset:number)=>Promise<Page>){
  const add=(root:HTMLElement,tag:string,text:string)=>{
    const el=document.createElement(tag);el.textContent=text;root.append(el);return el
  }
  const button=add(parent,'button','选择文件')
  button.hidden=true
  const dialog=document.createElement('dialog')
  document.body.append(dialog)
  const head=add(dialog,'div','')
  const up=add(head,'button','上一级')
  const path=add(head,'b','项目文件')
  add(head,'button','取消').onclick=()=>dialog.close()
  const list=add(dialog,'div','')
  list.className='files'
  const done=add(dialog,'button','引用所选路径') as HTMLButtonElement
  done.disabled=true
  let version=0,folder=''
  const selected=new Map<string,HTMLElement>()
  const update=()=>{
    done.textContent='引用 '+selected.size+' 个文件 · 仅填入草稿'
    done.disabled=!selected.size
  }
  async function load(dir:string,offset=0){
    const v=++version
    folder=dir
    path.textContent=dir||'项目文件'
    up.hidden=!dir
    if(!offset)list.replaceChildren()
    const wait=add(list,'p','读取中…')
    try{
      const page=await read(dir,offset)
      if(version!==v)return
      wait.remove()
      for(const [name,isDir] of page.entries){
        const relative=[dir,name].filter(Boolean).join('/')
        const full=page.root.replace(/\/$/,'')+'/'+relative
        const row=add(list,'button',(isDir?'▸  ':'')+name)
        row.setAttribute('aria-pressed',String(selected.has(full)))
        row.onclick=()=>{
          if(isDir)return void load(relative)
          if(selected.has(full))selected.delete(full)
          else selected.set(full,row)
          row.setAttribute('aria-pressed',String(selected.has(full)))
          update()
        }
      }
      if(!page.entries.length)add(list,'p','没有可选的文件')
      if(page.more){
        const next=add(list,'button','加载更多')
        next.onclick=()=>{next.remove();void load(dir,offset+page.entries.length)}
      }
    }catch{wait.textContent='无法读取。请检查 Mac 授权、磁盘及网络。'}
  }
  up.onclick=()=>void load(folder.split('/').slice(0,-1).join('/'))
  button.onclick=()=>{selected.clear();update();dialog.showModal();void load('')}
  done.onclick=()=>{
    if(!selected.size)return
    const suffix=[...selected.keys()].map(quotePath).join(' ')
    draft.value+=(draft.value?' ':'')+suffix
    dialog.close()
    draft.focus()
  }
  return {update:(allowed:boolean)=>{button.hidden=!allowed;if(!allowed&&dialog.open)dialog.close()},
    dispose:()=>{version++;dialog.close();dialog.remove()}}
}
