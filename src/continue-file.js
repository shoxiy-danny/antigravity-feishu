// 重启续跑遗言：restart-agy.sh 写文件，新进程启动后读文件并立即标 consumed。
// 纯函数 parseContinue 与磁盘读写分离，每个失败分支都带明确 reason，便于日志排查。
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'

export const CONTINUE_TTL_MS = 10 * 60_000

/**
 * 解析重启续跑文件内容。纯函数，不碰磁盘。
 * @param {string} raw
 * @param {number} now
 * @returns {{ ok: true, text: string, chatId: string, ts: number }
 *          |{ ok: false, reason: string }}
 */
export function parseContinue(raw, now = Date.now()) {
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'unparsable' }
  }
  if (!data || typeof data !== 'object') return { ok: false, reason: 'invalid object' }
  if (data.consumed) return { ok: false, reason: 'already consumed' }
  const text = typeof data.text === 'string' ? data.text.trim() : ''
  if (!text) return { ok: false, reason: 'no text' }
  const ts = Number(data.ts) || 0
  const age = now - ts
  if (!Number.isFinite(age) || age > CONTINUE_TTL_MS) {
    return { ok: false, reason: `expired (age=${age}ms)` }
  }
  if (age < -60_000) {
    return { ok: false, reason: `future ts (age=${age}ms)` }
  }
  const chatId = typeof data.chatId === 'string' ? data.chatId.trim() : ''
  return { ok: true, text, chatId, ts }
}

/**
 * 写入续跑遗言（原子写，防半截 JSON）。
 */
export function writeContinueFile(file, { text, chatId = '', ts = Date.now() }) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}`
  writeFileSync(tmp, `${JSON.stringify({ text: String(text || ''), chatId: String(chatId || ''), ts })}\n`)
  renameSync(tmp, file)
}

/**
 * 读取并立即标记 consumed（防崩溃死循环重投）。
 */
export function takeContinueFile(file, now = Date.now()) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return { ok: false, reason: 'no file', file }
  }
  try {
    writeFileSync(file, `${JSON.stringify({ consumed: true, consumedAt: now })}\n`)
  } catch {
    // 只读等异常场景仍照常消费内容，不因回写失败吞掉遗言
  }
  return { ...parseContinue(raw, now), file, bytes: raw.length }
}
