// 账号配额：直接调 `agy usage --json`，不自己猜接口。
// 返回两组 —— Gemini 一组、Claude/GPT 一组，每组各有周额度和 5 小时额度。
// 这个命令会另起一个 agy 进程做一次 RPC，所以结果缓存一小会儿。
import { execFile } from 'node:child_process'

const CACHE_MS = 60_000
let cache = { at: 0, value: null }
let inflight = null

function pad(n) {
  return String(n).padStart(2, '0')
}

// reset_time 是 UTC，卡片上要显示本机时区；满额未开始计时的桶会给 Unix 纪元起点，按空处理
export function fmtReset(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime()) || d.getTime() <= 86_400_000) return ''
  const now = new Date()
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const sameDay = d.toDateString() === now.toDateString()
  return sameDay ? `今天 ${hm}` : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`
}

export function fmtPct(fraction) {
  const n = Number(fraction)
  if (!Number.isFinite(n)) return '-'
  const pct = n * 100
  if (pct >= 99.95) return '100%'
  return `${pct.toFixed(1)}%`
}

function fmtIntPct(fraction) {
  const n = Number(fraction)
  if (!Number.isFinite(n)) return ''
  return `${Math.max(0, Math.min(100, Math.round(n * 100)))}%`
}

function parseQuota(stdout) {
  const s = String(stdout || '')
  const start = s.indexOf('{')
  if (start < 0) return null
  let obj
  try {
    obj = JSON.parse(s.slice(start))
  } catch {
    return null
  }
  const groups = obj?.command?.data?.groups
  if (!Array.isArray(groups) || !groups.length) return null
  return {
    description: obj.command.data.description || '',
    groups: groups.map((g) => ({
      name: g.name || '',
      description: g.description || '',
      buckets: (g.buckets || []).map((b) => ({
        id: b.id || '',
        name: b.name || '',
        window: b.window || '',
        remaining: b.remaining_fraction,
        reset: b.reset_time || '',
        description: b.description || '',
      })),
    })),
  }
}

export const QUOTA_LOW_THRESHOLD = 0.15

export function peekQuotaCache() {
  return cache.value ? { value: cache.value, at: cache.at } : null
}

function isClaudeGroup(g) {
  return /claude|gpt/i.test(String(g?.name || ''))
}

function isGeminiGroup(g) {
  return /gemini/i.test(String(g?.name || ''))
}

// 按当前模型定位所属配额组与另一组，生成低额/限流时的跨池切换建议
export function quotaHintForModel(quota, modelId, { threshold = QUOTA_LOW_THRESHOLD } = {}) {
  const groups = quota?.groups
  if (!Array.isArray(groups) || !groups.length) return null
  const isClaude = /^claude-/i.test(String(modelId || ''))
  const cur = groups.find((g) => (isClaude ? isClaudeGroup(g) : isGeminiGroup(g))) || groups[0]
  const other = groups.find((g) => g !== cur) || null
  const cur5h = (cur.buckets || []).find((b) => b.window === '5h')
  const curW = (cur.buckets || []).find((b) => b.window === 'weekly')
  const other5h = (other?.buckets || []).find((b) => b.window === '5h')
  const otherW = (other?.buckets || []).find((b) => b.window === 'weekly')

  const cur5hVal = cur5h?.remaining != null && Number.isFinite(Number(cur5h.remaining)) ? Number(cur5h.remaining) : null
  const curWVal = curW?.remaining != null && Number.isFinite(Number(curW.remaining)) ? Number(curW.remaining) : null
  const low5h = cur5hVal !== null && cur5hVal <= threshold
  const lowW = curWVal !== null && curWVal <= 0.1
  const low = low5h || lowW

  const curLabel = isClaude ? 'Claude / GPT' : 'Gemini'
  const otherLabel = isClaude ? 'Gemini' : 'Claude / GPT'
  const otherTip = isClaude ? '/g4n' : '/opus'

  const parts = []
  if (cur5hVal !== null) {
    const reset = fmtReset(cur5h.reset)
    parts.push(`${curLabel} 5 小时剩余 ${fmtPct(cur5hVal)}${reset ? `（${reset} 恢复）` : ''}`)
  }
  if (lowW && curWVal !== null) {
    const reset = fmtReset(curW.reset)
    parts.push(`周额度剩余 ${fmtPct(curWVal)}${reset ? `（${reset} 恢复）` : ''}`)
  }
  const otherRemain = other5h?.remaining != null && Number.isFinite(Number(other5h.remaining))
    ? Number(other5h.remaining)
    : (otherW?.remaining != null && Number.isFinite(Number(otherW.remaining)) ? Number(otherW.remaining) : null)
  if (other && otherRemain !== null && otherRemain > threshold) {
    parts.push(`另一组 ${otherLabel} 剩余 ${fmtPct(otherRemain)}，可用 /model 或 ${otherTip} 切换`)
  }
  return {
    groupKey: isClaude ? 'claude' : 'gemini',
    low,
    remaining5h: cur5hVal,
    remainingWeekly: curWVal,
    summary: parts.join('；'),
  }
}

// 绿头 Done 卡标题后缀（不带括号），如 "5h-59% wk-56%"；无有效配额返回空串
export function formatQuotaTag(quota, modelId) {
  const groups = quota?.groups
  if (!Array.isArray(groups) || !groups.length) return ''
  const isClaude = /^claude-/i.test(String(modelId || ''))
  const cur = groups.find((g) => (isClaude ? isClaudeGroup(g) : isGeminiGroup(g))) || groups[0]
  const b5h = (cur?.buckets || []).find((b) => b.window === '5h')
  const bW = (cur?.buckets || []).find((b) => b.window === 'weekly')
  const p5h = b5h?.remaining != null ? fmtIntPct(b5h.remaining) : ''
  const pW = bW?.remaining != null ? fmtIntPct(bW.remaining) : ''
  const parts = []
  if (p5h) parts.push(`5h-${p5h}`)
  if (pW) parts.push(`wk-${pW}`)
  return parts.join(' ')
}

export function fetchQuota({ bin, timeoutMs = 20_000, fresh = false } = {}) {
  const now = Date.now()
  if (!fresh && cache.value && now - cache.at < CACHE_MS) return Promise.resolve(cache.value)
  if (inflight) return inflight
  inflight = new Promise((resolve) => {
    execFile(bin, ['usage', '--json'], { timeout: timeoutMs, maxBuffer: 4 << 20 }, (err, stdout) => {
      inflight = null
      const quota = err ? null : parseQuota(stdout)
      if (quota) cache = { at: Date.now(), value: quota }
      resolve(quota)
    })
  })
  return inflight
}
