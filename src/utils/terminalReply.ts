// xterm sends focus reports when switching panes, even without a keystroke.
export function isTerminalReply(data:string){
  return data==='\x1b[I'||data==='\x1b[O'||/^\x1b(?:\[\??\d+;\d+R|\[[?>][\d;]+c|\[0n|\](?:10|11|12);rgb:[\da-fA-F/]+(?:\x07|\x1b\\))$/.test(data)
}
