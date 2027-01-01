import type {IBuffer} from '@xterm/xterm'

// agyr uses reverse-layout fzf. Do not interpret ordinary shell output as a menu.
export function agyrMenu(buffer:IBuffer){
  if(buffer.type!=='alternate')return
  const text=(i:number)=>buffer.getLine(i)?.translateToString(true).trim()||''
  const prompt=text(0)
  if(!/^搜索\s*›/.test(prompt))return
  let header=1
  while(header<Math.min(buffer.length,6)&&!text(header).includes('条历史对话'))header++
  if(header>=Math.min(buffer.length,6))return
  const entries=[]
  for(let i=header+1;i<buffer.length;i++){
    const line=buffer.getLine(i)
    const label=text(i).replace(/^[▌▎>▏┃] */u,'').trim()
    if(!line||!label)continue
    const marker=line.getCell(0)
    const selected=!!(marker?.isBold()||line.getCell(2)?.isInverse()||marker?.getChars()==='>')
    entries.push({label,selected})
  }
  return {prompt,entries}
}
