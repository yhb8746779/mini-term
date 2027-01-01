// Keep edits local until submission. Only the explicit Enter action sends a CR.
export function flattenDraft(text:string){
  const lines=text.split(/[\r\n\u2028\u2029]+/)
  if(lines.length===1)return text
  return lines.map((line,i)=>{
    if(i>0)line=line.replace(/^[ \t]+/,'')
    if(i<lines.length-1)line=line.replace(/[ \t]+$/,'')
    return line
  }).filter(Boolean).join(' ')
}
