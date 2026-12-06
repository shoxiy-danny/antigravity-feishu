// ACP 协议层：在 AcpTransport 之上包一层语义化 API。
// 实测坑位（1.5.22）：
//   - session/prompt 的参数是 prompt（单数），写成 prompts 会静默失败
//   - MCP 工具每次调用都会发 session/request_permission，不回应整个 turn 卡死
//   - agy 自己会自动升级二进制，协议字段可能随版本变，所以 initialize 结果要保留供探测
import { EventEmitter } from 'node:events'
import { AcpTransport } from './acp-transport.js'

export class AcpClient extends EventEmitter {
  #t
  #init = null
  #sessions = new Map()

  constructor(opts = {}) {
    super()
    this.#t = new AcpTransport(opts)
    this.#t.on('notification', (msg) => this.#onNotification(msg))
    this.#t.on('clientRequest', (msg) => this.emit('clientRequest', msg))
    this.#t.on('stderr', (d) => this.emit('stderr', d))
    this.#t.on('exit', (info) => this.emit('exit', info))
    this.#t.on('error', (err) => this.emit('error', err))
    this.#t.on('badline', (line) => this.emit('badline', line))
  }

  get transport() {
    return this.#t
  }

  get initInfo() {
    return this.#init
  }

  start() {
    this.#t.start()
    return this
  }

  async initialize({
    clientCapabilities = {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      elicitation: { form: {} },
    },
    protocolVersion = 1,
  } = {}) {
    const res = await this.#t.request(
      'initialize',
      { protocolVersion, clientCapabilities },
      { timeout: 30000 },
    )
    this.#init = res
    return res
  }

  // agy 升级后 _meta 契约可能变，缺了要能降级而不是崩
  capabilities() {
    const caps = this.#init?.agentCapabilities || {}
    return {
      loadSession: !!caps.loadSession,
      image: !!caps.promptCapabilities?.image,
      audio: !!caps.promptCapabilities?.audio,
      embeddedContext: !!caps.promptCapabilities?.embeddedContext,
      tierMeta: !!caps._meta?.antigravity?.tier,
      systemPromptAppend: !!caps._meta?.antigravity?.systemPrompt?.append,
      autoReview: !!caps._meta?.antigravity?.autoReview,
      version: this.#init?.agentInfo?.version || null,
    }
  }

  // 只用 agy 自带的系统提示词，不通过 _meta.antigravity.systemPrompt.append 追加任何内容。
  // 这是主人明确的要求：不让桥替 agy 决定它是什么、该怎么干活。
  async newSession({ cwd = process.env.HOME, mcpServers = [] } = {}) {
    const res = await this.#t.request('session/new', { cwd, mcpServers }, { timeout: 60000 })
    const state = {
      sessionId: res.sessionId,
      cwd,
      models: res.models,
      modes: res.modes,
      configOptions: res.configOptions,
      tier: res._meta?.antigravity?.tier || null,
      commands: [],
    }
    this.#sessions.set(res.sessionId, state)
    this.emit('sessionNew', state)
    return state
  }

  async loadSession(sessionId, { cwd = process.env.HOME, mcpServers = [] } = {}) {
    const res = await this.#t.request('session/load', { sessionId, cwd, mcpServers }, { timeout: 60000 })
    const state = {
      sessionId,
      cwd,
      models: res?.models,
      modes: res?.modes,
      configOptions: res?.configOptions,
      tier: res?._meta?.antigravity?.tier || null,
      commands: this.#sessions.get(sessionId)?.commands || [],
    }
    this.#sessions.set(sessionId, state)
    return state
  }

  async listSessions({ cwd = process.env.HOME } = {}) {
    const res = await this.#t.request('session/list', { cwd }, { timeout: 30000 })
    return res?.sessions || res || []
  }

  // content 可以是纯文本，也可以是 ACP 的 ContentBlock 数组（图片、资源等）
  async prompt(sessionId, content, { timeout = 0 } = {}) {
    const prompt = Array.isArray(content)
      ? content
      : [{ type: 'text', text: String(content ?? '') }]
    const res = await this.#t.request(
      'session/prompt',
      { sessionId, prompt },
      { timeout },
    )
    const st = this.#sessions.get(sessionId)
    if (st && res?.usage) st.lastUsage = res.usage
    return res
  }

  async setConfig(sessionId, configId, value) {
    const res = await this.#t.request(
      'session/set_config_option',
      { sessionId, configId, value },
      { timeout: 30000 },
    )
    const st = this.#sessions.get(sessionId)
    if (st && res) {
      if (res.models) st.models = res.models
      if (res.modes) st.modes = res.modes
      if (res.configOptions) st.configOptions = res.configOptions
    }
    return res
  }

  // session/cancel 是单向通知：agy 不回包，只把当前轮次中断成 stopReason=cancelled。
  // 等回包会白等 15 秒（实测），所以这里发完就当成功。
  async cancel(sessionId) {
    this.#t.notify('session/cancel', { sessionId })
    return { cancelled: true }
  }

  async closeSession(sessionId) {
    const r = await this.#t.request('session/close', { sessionId }, { timeout: 15000 }).catch(() => null)
    this.#sessions.delete(sessionId)
    return r
  }

  session(sessionId) {
    return this.#sessions.get(sessionId)
  }

  // available_commands_update 是 session/new 之后异步到的，别假设立刻就绪
  async waitForCommands(sessionId, { timeout = 5000 } = {}) {
    const st = this.#sessions.get(sessionId)
    if (!st) return []
    if (st.commands.length) return st.commands
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off('update', onUpdate)
        resolve(st.commands)
      }, timeout)
      const onUpdate = ({ sessionId: sid, update }) => {
        if (sid === sessionId && update.sessionUpdate === 'available_commands_update') {
          clearTimeout(timer)
          this.off('update', onUpdate)
          resolve(st.commands)
        }
      }
      this.on('update', onUpdate)
    })
  }

  respond(id, result) {
    this.#t.respond(id, result)
  }

  respondError(id, code, message) {
    this.#t.respondError(id, code, message)
  }

  #onNotification(msg) {
    const u = msg.params?.update
    if (msg.method === 'session/update' && u) {
      const st = this.#sessions.get(msg.params.sessionId)
      if (u.sessionUpdate === 'available_commands_update') {
        if (st) st.commands = (u.availableCommands || []).map((c) => ({ name: c.name, description: c.description }))
      } else if (u.sessionUpdate === 'usage_update') {
        // used/size 是上下文窗口占用，与 prompt 返回的 token 明细是两码事
        if (st) st.contextUsage = { used: u.used, size: u.size }
      }
      this.emit('update', { sessionId: msg.params.sessionId, update: u })
      return
    }
    this.emit('notification', msg)
  }

  close() {
    this.#t.close()
  }
}

// 1.5.25+ ACP autoReview 元数据提取（兼容挂在 params._meta 或 toolCall._meta）
export function extractAutoReview(params) {
  if (!params || typeof params !== 'object') return null
  const hit =
    params._meta?.antigravity?.autoReview ??
    params.toolCall?._meta?.antigravity?.autoReview ??
    params._meta?.autoReview ??
    params.toolCall?._meta?.autoReview ??
    null
  if (hit == null || hit === false) return null
  return hit
}

// 将 autoReview 元数据收敛成审批卡可读短因；字段不固定时退回紧凑 JSON
export function formatAutoReviewReason(meta) {
  if (meta == null || meta === false) return ''
  const clean = (s) => String(s).replace(/[`\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (typeof meta === 'string') return clean(meta).slice(0, 160)
  if (typeof meta !== 'object') return ''
  const keys = ['escalationReason', 'reason', 'escalationTrigger', 'trigger', 'rule', 'policy', 'source', 'decision', 'status']
  const parts = []
  const seen = new Set()
  for (const k of keys) {
    const v = meta[k]
    if (v == null || v === '' || typeof v === 'boolean') continue
    const text = clean(typeof v === 'object' ? JSON.stringify(v) : v)
    if (text && !seen.has(text)) {
      seen.add(text)
      parts.push(text)
    }
    if (parts.length >= 2) break
  }
  if (parts.length) return parts.join(' / ').slice(0, 160)
  try {
    const raw = clean(JSON.stringify(meta))
    return raw === '{}' ? '' : raw.slice(0, 160)
  } catch {
    return ''
  }
}
