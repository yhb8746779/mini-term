import test from 'node:test'
import assert from 'node:assert/strict'
import xterm from '@xterm/xterm'
import {agyrMenu} from './agyrMenu.ts'

test('agyr menu follows focus in the alternate screen and disappears on exit',async()=>{
  const term=new xterm.Terminal({cols:110,rows:45})
  const write=data=>new Promise(resolve=>term.write(data,resolve))
  const menu=()=>agyrMenu(term.buffer.active)
  const header='搜索 › \r\n 3/3 ───\r\n  demo · 2 条历史对话    ↑↓ 选择  Enter 确认  Esc 退出\r\n'
  await write(header)
  assert.equal(menu(),undefined)
  await write('\x1b[?1049h\x1b[H'+header+'\x1b[1m▌ ＋ 新开对话\x1b[0m\r\n▌ 订单\r\n▌ 系统')
  assert.equal(menu().entries.find(e=>e.selected).label,'＋ 新开对话')
  await write('\x1b[4;1H\x1b[2m▌\x1b[0m\x1b[5;1H\x1b[1;38;5;161;48;5;236m▌\x1b[0m')
  assert.deepEqual(menu().entries.filter(e=>e.selected),[{label:'订单',selected:true}])
  await write('\x1b[?1049l')
  assert.equal(menu(),undefined)
  term.dispose()
})
