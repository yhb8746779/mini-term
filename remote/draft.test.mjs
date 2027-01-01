import test from 'node:test'
import assert from 'node:assert/strict'
import {flattenDraft} from './draft.ts'

test('phone drafts drop accidental returns and join pasted lines without merging words',()=>{
  assert.equal(flattenDraft('\r\n帮我看看\n\nERP 进度\r'),'帮我看看 ERP 进度')
  assert.equal(flattenDraft('agyr\r\n   --dan\n'),'agyr --dan')
  assert.equal(flattenDraft('a \n  \n\tb\u2028c\u2029d'),'a b c d')
  assert.equal(flattenDraft(' \n\r\n   '),'')
})
test('preserve same-line shell spacing, literal escapes and controls for validation',()=>{
  for(const text of ['  echo "a  b"  ','a\\nb','\x03','\x1b[A','a\tb'])assert.equal(flattenDraft(text),text)
})
