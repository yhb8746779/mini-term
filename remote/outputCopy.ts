import type {IBuffer} from '@xterm/xterm'

// xterm already removed escape sequences. Join only soft wraps, keeping indentation.
export function outputText(buffer:IBuffer,limit=350){
  const lines:string[]=[]
  for(let i=Math.max(0,buffer.length-limit);i<buffer.length;i++){
    const line=buffer.getLine(i)
    if(!line)continue
    const text=line.translateToString(true)
    if(line.isWrapped&&lines.length)lines[lines.length-1]+=text
    else lines.push(text)
  }
  return lines.join('\n').trimEnd()
}
export function selectedText(container:HTMLElement){
  if(container.tagName==='TEXTAREA'){
    const field=container as HTMLTextAreaElement
    return field.value.slice(field.selectionStart,field.selectionEnd)
  }
  const s=window.getSelection()
  return s&&!s.isCollapsed&&container.contains(s.anchorNode)&&container.contains(s.focusNode)?s.toString():''
}
export function copyPanel(){
  const modal=document.createElement('dialog')
  modal.className='output-copy'
  document.body.append(modal)
  const header=document.createElement('div')
  const title=document.createElement('b')
  title.textContent='复制终端输出'
  const close=document.createElement('button')
  close.textContent='关闭'
  close.onclick=()=>modal.close()
  header.append(title,close)
  const note=document.createElement('small')
  note.setAttribute('role','status')
  const text=document.createElement('textarea')
  text.readOnly=true
  text.setAttribute('aria-label','终端输出，可长按选择文字')
  const actions=document.createElement('div')
  const part=document.createElement('button'),all=document.createElement('button')
  part.textContent='复制选中'
  all.textContent='复制全部'
  actions.append(part,all)
  modal.append(header,note,text,actions)
  async function copy(full:boolean){
    const from=full?0:text.selectionStart,to=full?text.value.length:text.selectionEnd
    if(from===to){note.textContent='请先长按文字，拖动选中需要的部分。';return}
    const value=text.value.slice(from,to)
    try{
      await navigator.clipboard.writeText(value)
    }catch{
      text.focus()
      text.setSelectionRange(from,to)
      try{if(!document.execCommand('copy'))throw Error()}catch{
        note.textContent='浏览器未允许自动复制，请长按选中的文字，点「复制」。'
        return
      }
    }
    note.textContent=full?'已复制全部显示内容':'已复制选中文字'
  }
  part.onmousedown=all.onmousedown=e=>e.preventDefault()
  part.onclick=()=>void copy(false)
  all.onclick=()=>void copy(true)
  modal.onclose=()=>{text.value=''}
  return {
    open(value:string,selected=false){
      if(modal.open)return
      text.value=value
      note.textContent=!value?'暂无终端输出':selected?'已提取选中文字，点「复制全部」即可复制。':'已暂停此处刷新，长按可选取部分文字。'
      part.disabled=all.disabled=!value
      modal.showModal()
      text.scrollTop=text.scrollHeight
    },
    dispose(){modal.close();modal.remove()}
  }
}

// A long press starts before the browser creates its selection. Keep the text
// nodes stable during that gap and while the selection handles are moving.
export function directSelection(output:HTMLElement,refresh:()=>void){
  let pressing=false
  let timer:ReturnType<typeof setTimeout>|undefined
  const held=()=>!output.hidden&&(pressing||!!selectedText(output))
  const start=()=>{clearTimeout(timer);pressing=true}
  const end=()=>{
    clearTimeout(timer)
    timer=setTimeout(()=>{pressing=false;if(!held())refresh()},240)
  }
  const changed=()=>{if(!output.hidden&&!held())refresh()}
  output.addEventListener('select',changed)
  output.addEventListener('selectionchange',changed)
  output.addEventListener('touchstart',start,{passive:true})
  output.addEventListener('touchend',end,{passive:true})
  output.addEventListener('touchcancel',end,{passive:true})
  document.addEventListener('selectionchange',changed)
  return {held,dispose(){
    clearTimeout(timer)
    output.removeEventListener('select',changed)
    output.removeEventListener('selectionchange',changed)
    output.removeEventListener('touchstart',start)
    output.removeEventListener('touchend',end)
    output.removeEventListener('touchcancel',end)
    document.removeEventListener('selectionchange',changed)
  }}
}
