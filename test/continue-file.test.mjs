import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONTINUE_TTL_MS, parseContinue, takeContinueFile, writeContinueFile } from '../src/continue-file.js'

test('parseContinue 正常解析含 chatId 与空 chatId 的有效遗言', () => {
  const now = 1_700_000_000_000
  const r1 = parseContinue(JSON.stringify({ text: '验证进度卡', chatId: 'oc_123', ts: now - 5000 }), now)
  assert.deepEqual(r1, { ok: true, text: '验证进度卡', chatId: 'oc_123', ts: now - 5000 })

  const r2 = parseContinue(JSON.stringify({ text: '自动推断会话', chatId: '', ts: now }), now)
  assert.deepEqual(r2, { ok: true, text: '自动推断会话', chatId: '', ts: now })
})

test('parseContinue 拒绝损坏 JSON、已消费、空文本、过期记录', () => {
  const now = 1_700_000_000_000
  assert.equal(parseContinue('{bad', now).reason, 'unparsable')
  assert.equal(parseContinue(JSON.stringify({ consumed: true }), now).reason, 'already consumed')
  assert.equal(parseContinue(JSON.stringify({ text: '   ', ts: now }), now).reason, 'no text')
  assert.match(parseContinue(JSON.stringify({ text: 'old', ts: now - CONTINUE_TTL_MS - 1 }), now).reason, /^expired/)
})

test('takeContinueFile 读取一次即标记 consumed，二次读取不重投', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-continue-'))
  try {
    const file = join(dir, 'restart-continue.json')
    const now = Date.now()
    writeContinueFile(file, { text: '跑一条验证命令', chatId: 'oc_abc', ts: now })

    const first = takeContinueFile(file, now + 1000)
    assert.equal(first.ok, true)
    assert.equal(first.text, '跑一条验证命令')
    assert.equal(first.chatId, 'oc_abc')

    const disk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(disk.consumed, true)

    const second = takeContinueFile(file, now + 2000)
    assert.equal(second.ok, false)
    assert.equal(second.reason, 'already consumed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('takeContinueFile 文件不存在时返回 no file', () => {
  const res = takeContinueFile('/tmp/agy-nonexistent-continue-xyz.json')
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'no file')
})
