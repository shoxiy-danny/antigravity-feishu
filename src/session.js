// 会话状态：飞书路由键（appId::chatId）→ agy sessionId 的映射，落盘以便桥重启后恢复。
// 重启恢复靠 session/load，不是重建会话，历史才接得上。
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'

export const ROUTE_SEP = '::'
const MAX_ORIGINS = 200
const MAX_TITLES = 200

export function makeRouteKey(appId, chatId) {
  const c = String(chatId || '').trim()
  const a = String(appId || '').trim()
  if (!a) return c
  return `${a}${ROUTE_SEP}${c}`
}

export function parseRouteKey(key, fallbackAppId = '') {
  const raw = String(key || '').trim()
  const idx = raw.indexOf(ROUTE_SEP)
  if (idx > 0) {
    return { appId: raw.slice(0, idx), chatId: raw.slice(idx + ROUTE_SEP.length) }
  }
  return { appId: String(fallbackAppId || ''), chatId: raw }
}

// 按 key 合并并发异步调用：同 key 在途请求共享同一个 Promise，防止重复 session/load 互杀。
export function createSingleFlight() {
  const pending = new Map()
  return {
    run(key, fn) {
      const k = String(key)
      const hit = pending.get(k)
      if (hit) return hit
      const job = Promise.resolve().then(fn).finally(() => {
        if (pending.get(k) === job) pending.delete(k)
      })
      pending.set(k, job)
      return job
    },
    has(key) {
      return pending.has(String(key))
    },
    wait(key) {
      return pending.get(String(key)) || Promise.resolve()
    },
  }
}

export class SessionStore {
  #path
  #data = { sessions: {}, origins: {}, titles: {} }
  #dirty = false
  #timer = null

  constructor(path, { primaryAppId = '' } = {}) {
    this.#path = path
    this.#load()
    if (primaryAppId) this.migrateLegacyKeys(primaryAppId)
  }

  #load() {
    try {
      if (!existsSync(this.#path)) return
      const raw = readFileSync(this.#path, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && parsed.sessions) {
        this.#data = {
          sessions: parsed.sessions,
          origins: parsed.origins && typeof parsed.origins === 'object' ? parsed.origins : {},
          titles: parsed.titles && typeof parsed.titles === 'object' ? parsed.titles : {},
        }
      }
    } catch (err) {
      process.stderr.write(`[store] 读取失败，按空处理: ${err?.message || err}\n`)
    }
  }

  // 把旧版单 bot 的裸 chatId 键无损迁移到 primaryAppId::chatId
  migrateLegacyKeys(primaryAppId) {
    const appId = String(primaryAppId || '').trim()
    if (!appId) return 0
    let moved = 0
    for (const [k, v] of Object.entries(this.#data.sessions)) {
      if (k.includes(ROUTE_SEP)) continue
      const nextKey = makeRouteKey(appId, k)
      if (!this.#data.sessions[nextKey]) {
        this.#data.sessions[nextKey] = { ...v }
        if (v?.sessionId && !this.#data.origins[v.sessionId]) {
          this.#data.origins[v.sessionId] = appId
        }
      }
      delete this.#data.sessions[k]
      moved += 1
    }
    if (moved > 0) this.#touch()
    return moved
  }

  // 原子写：先写临时文件再 rename，避免断电写出半个 json
  flush() {
    if (!this.#dirty) return
    try {
      mkdirSync(dirname(this.#path), { recursive: true })
      const tmp = this.#path + '.tmp'
      writeFileSync(tmp, JSON.stringify(this.#data, null, 2))
      renameSync(tmp, this.#path)
      this.#dirty = false
    } catch (err) {
      process.stderr.write(`[store] 写入失败: ${err?.message || err}\n`)
    }
  }

  #touch() {
    this.#dirty = true
    if (this.#timer) return
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.flush()
    }, 800)
    this.#timer.unref?.()
  }

  #recordOrigin(sessionId, appId) {
    if (!sessionId || !appId) return
    if (!this.#data.origins || typeof this.#data.origins !== 'object') this.#data.origins = {}
    delete this.#data.origins[sessionId]
    this.#data.origins[sessionId] = appId
    const keys = Object.keys(this.#data.origins)
    while (keys.length > MAX_ORIGINS) {
      delete this.#data.origins[keys.shift()]
    }
  }

  key(routeKey) {
    return String(routeKey)
  }

  get(routeKey) {
    return this.#data.sessions[this.key(routeKey)] || null
  }

  set(routeKey, patch) {
    const k = this.key(routeKey)
    const prev = this.#data.sessions[k] || {}
    const next = { ...prev, ...patch, updatedAt: new Date().toISOString() }
    this.#data.sessions[k] = next
    const { appId } = parseRouteKey(k)
    if (next.sessionId && appId) this.#recordOrigin(next.sessionId, appId)
    this.#touch()
    return next
  }

  // 只更新部分字段，比如标题或当前模型，不动 sessionId
  patch(routeKey, fields) {
    const cur = this.get(routeKey)
    if (!cur) return null
    return this.set(routeKey, fields)
  }

  clear(routeKey) {
    delete this.#data.sessions[this.key(routeKey)]
    this.#touch()
  }

  list(fallbackAppId = '') {
    return Object.entries(this.#data.sessions).map(([key, v]) => {
      const { appId, chatId } = parseRouteKey(key, fallbackAppId)
      return { key, appId, chatId, ...v }
    })
  }

  findBySessionId(sessionId, fallbackAppId = '') {
    const sid = String(sessionId || '')
    if (!sid) return []
    return this.list(fallbackAppId).filter((r) => r.sessionId === sid)
  }

  originOf(sessionId) {
    return this.#data.origins?.[String(sessionId || '')] || ''
  }

  originsSnapshot() {
    return { ...(this.#data.origins || {}) }
  }

  setTitle(sessionId, title) {
    const sid = String(sessionId || '').trim()
    const clean = String(title || '').trim().slice(0, 60)
    if (!sid || !clean) return ''
    if (!this.#data.titles || typeof this.#data.titles !== 'object') this.#data.titles = {}
    delete this.#data.titles[sid]
    this.#data.titles[sid] = clean
    const keys = Object.keys(this.#data.titles)
    while (keys.length > MAX_TITLES) {
      delete this.#data.titles[keys.shift()]
    }
    this.#touch()
    return clean
  }

  titleOf(sessionId) {
    return this.#data.titles?.[String(sessionId || '')] || ''
  }

  titlesSnapshot() {
    return { ...(this.#data.titles || {}) }
  }
}
