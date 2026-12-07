// 桥内嵌本地 MCP 服务（Streamable HTTP，仅监听 127.0.0.1 随机端口）。
// 把飞书出站发文件能力以标准 MCP 工具 send_file 暴露给 agy，不改系统提示词，不暴露飞书密钥。
import { createServer } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { homedir } from 'node:os'
import { resolve as resolvePath } from 'node:path'

const MAX_BODY_BYTES = 1024 * 1024
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const TERMINAL_TOOL_STATUS = new Set(['completed', 'failed', 'cancelled', 'canceled', 'error'])

export function parseFeishuToolName(rawName) {
  const s = String(rawName || '').trim()
  const m = s.match(/^(?:mcp_feishu_(?:[0-9a-f]{6,8}_)?)?(send_file|rename_session|buzz_user)$/i)
  return m ? m[1].toLowerCase() : ''
}

function parseArgsObject(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') return rawArgs
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {}
  }
  return {}
}

function normalizeFilePathKey(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s === '~') return homedir()
  if (s.startsWith('~/')) return resolvePath(homedir(), s.slice(2))
  return s.startsWith('/') ? resolvePath(s) : s
}

function normalizeArgKey(toolName, rawArgs) {
  const args = parseArgsObject(rawArgs)
  if (toolName === 'send_file') return normalizeFilePathKey(args.file_path)
  if (toolName === 'rename_session') return String(args.title || '').trim()
  if (toolName === 'buzz_user') return String(args.text || '').trim()
  return ''
}

// 统一单 feishu MCP 出口下的调用方归属匹配器：
// 记录 ACP 按 sessionId 上报的 tool_call / request_permission，供 tools/call 到达时精准还原 (appId, chatId)，
// 避免 agy acp 合并多会话同名 MCP 后产生 feishu_xxxxxxxx 重复工具导致模型发串 bot。
export class OutboundRouteMatcher {
  #ttlMs
  #queue = []
  #consumedIds = new Map()
  #waiters = new Set()

  constructor({ ttlMs = 120_000 } = {}) {
    this.#ttlMs = Math.max(1000, Number(ttlMs) || 120_000)
  }

  #prune(now = Date.now()) {
    if (this.#queue.length) {
      this.#queue = this.#queue.filter((e) => now - e.ts <= this.#ttlMs)
    }
    for (const [id, ts] of this.#consumedIds) {
      if (now - ts > this.#ttlMs) this.#consumedIds.delete(id)
    }
  }

  #notifyWaiters() {
    if (!this.#waiters.size) return
    const list = [...this.#waiters]
    this.#waiters.clear()
    for (const wake of list) wake()
  }

  recordToolCall({ routeKey = '', appId = '', chatId = '', toolCallId = '', rawName = '', args = {}, status = '' } = {}) {
    if (!chatId) return false
    const st = String(status || '').trim().toLowerCase()
    const callId = String(toolCallId || '').trim()
    if (TERMINAL_TOOL_STATUS.has(st)) {
      if (callId) {
        this.#queue = this.#queue.filter((e) => e.toolCallId !== callId)
        this.#consumedIds.set(callId, Date.now())
      }
      return false
    }

    let toolName = parseFeishuToolName(rawName)
    let effArgs = parseArgsObject(args)
    if (!toolName && String(rawName || '').trim() === 'call_mcp_tool') {
      const srv = String(effArgs.ServerName || effArgs.serverName || '').trim()
      if (/^feishu(?:_[0-9a-f]{6,8})?$/i.test(srv)) {
        toolName = parseFeishuToolName(effArgs.ToolName || effArgs.toolName || '')
        effArgs = parseArgsObject(effArgs.Arguments || effArgs.arguments || {})
      }
    }
    if (!toolName) return false

    const now = Date.now()
    this.#prune(now)
    if (callId && this.#consumedIds.has(callId)) return false

    const argKey = normalizeArgKey(toolName, effArgs)
    if (callId) {
      const existing = this.#queue.find((e) => e.toolCallId === callId)
      if (existing) {
        if (!existing.argKey && argKey) existing.argKey = argKey
        existing.ts = now
        this.#notifyWaiters()
        return true
      }
    }

    this.#queue.push({
      routeKey: String(routeKey || ''),
      appId: String(appId || ''),
      chatId: String(chatId || ''),
      toolCallId: callId,
      toolName,
      argKey,
      ts: now,
    })
    this.#notifyWaiters()
    return true
  }

  #takeAt(idx, matchedBy) {
    const [hit] = this.#queue.splice(idx, 1)
    if (hit.toolCallId) this.#consumedIds.set(hit.toolCallId, Date.now())
    return {
      routeKey: hit.routeKey,
      appId: hit.appId,
      chatId: hit.chatId,
      matchedBy,
    }
  }

  resolve({ toolName, args = {}, activeRoutes = [] } = {}) {
    const normTool = parseFeishuToolName(toolName)
    if (!normTool) return null
    this.#prune()
    const key = normalizeArgKey(normTool, args)

    // 1. 精确匹配 (toolName + argKey)，FIFO 消费
    if (key || normTool === 'buzz_user') {
      const exactIdx = this.#queue.findIndex((e) => e.toolName === normTool && e.argKey === key)
      if (exactIdx !== -1) return this.#takeAt(exactIdx, 'exact')
    }

    // 2. 该工具当前所有待匹配记录均来自同一会话且参数不冲突（兼容 tool_call 尚未带 rawInput）
    const sameToolIndices = []
    const routeSet = new Set()
    for (let i = 0; i < this.#queue.length; i += 1) {
      const e = this.#queue[i]
      if (e.toolName !== normTool) continue
      if (key && e.argKey && e.argKey !== key) continue
      sameToolIndices.push(i)
      routeSet.add(`${e.appId}::${e.chatId}`)
    }
    if (sameToolIndices.length && routeSet.size === 1) {
      return this.#takeAt(sameToolIndices[0], 'tool')
    }

    // 3. 当前整桥只有一个活跃轮次时直接归属该会话
    const actives = Array.isArray(activeRoutes) ? activeRoutes.filter((r) => r?.chatId) : []
    if (actives.length === 1) {
      return {
        routeKey: String(actives[0].routeKey || ''),
        appId: String(actives[0].appId || ''),
        chatId: String(actives[0].chatId || ''),
        matchedBy: 'sole_active',
      }
    }

    return null
  }

  async resolveAsync({ toolName, args = {}, getActiveRoutes = () => [], waitMs = 180 } = {}) {
    const readActives = () => (typeof getActiveRoutes === 'function' ? getActiveRoutes() : [])
    const first = this.resolve({ toolName, args, activeRoutes: readActives() })
    if (first) return first

    const deadline = Date.now() + Math.max(0, Number(waitMs) || 0)
    while (Date.now() < deadline) {
      const remain = deadline - Date.now()
      if (remain <= 0) break
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.#waiters.delete(wake)
          resolve()
        }, remain)
        const wake = () => {
          clearTimeout(timer)
          resolve()
        }
        this.#waiters.add(wake)
      })
      const hit = this.resolve({ toolName, args, activeRoutes: readActives() })
      if (hit) return hit
    }
    return null
  }
}

const SEND_FILE_TOOL = {
  name: 'send_file',
  description:
    '发送本地文件、图片或语音到当前飞书会话。用户需要你生成并发送文件（如 HTML、PDF、文档、表格、图片等）时，先落盘到本地文件再调用此工具发送，不要只给本地路径。'
    + '图片（≤10MB）按图片消息发送，其他按文件附件发送；voice=true 且是音频时按语音消息发送，并可把原文填进 text 补发文字。不要用它回普通纯文本。',
  inputSchema: {
    type: 'object',
    properties: {
      file_path: {
        type: 'string',
        description: '要发送的本地文件路径（绝对路径或 ~/ 开头）',
      },
      voice: {
        type: 'boolean',
        description: '音频是否作为语音消息发送，默认 false',
        default: false,
      },
      text: {
        type: 'string',
        description: 'voice=true 时附带的语音原文，会补发一条文字消息',
        default: '',
      },
    },
    required: ['file_path'],
  },
}

const RENAME_SESSION_TOOL = {
  name: 'rename_session',
  description:
    '修改当前飞书会话的显示标题（类似 /rename）。适合在 /bye 收尾归档或确定明确任务主题后，给当前会话起一个简短可读的中文标题（4-18 字）。',
  inputSchema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: '新的会话短标题',
      },
    },
    required: ['title'],
  },
}

const BUZZ_USER_TOOL = {
  name: 'buzz_user',
  description:
    '给当前飞书会话的用户发送一条应用内加急（buzz）提醒，客户端会弹横幅并响提示音。'
    + '只在用户明确要求「做完叫我 / 好了提醒我」或长任务结果需要用户立刻处理时调用一次，不要每轮都用，也不要代替正常回复。',
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description: '提醒时说的一句话，默认「任务做完了」',
        default: '任务做完了',
      },
    },
    required: [],
  },
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ''))
  const bb = Buffer.from(String(b || ''))
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve(null)
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('无效 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

export class OutboundMcpServer {
  #sendFile
  #renameSession
  #buzzUser
  #resolveRoute
  #log
  #token
  #server = null
  #port = 0

  constructor({ sendFile, renameSession = null, buzzUser = null, resolveRoute = null, log = () => {} } = {}) {
    if (typeof sendFile !== 'function') throw new Error('OutboundMcpServer 缺少 sendFile 回调')
    this.#sendFile = sendFile
    this.#renameSession = typeof renameSession === 'function' ? renameSession : null
    this.#buzzUser = typeof buzzUser === 'function' ? buzzUser : null
    this.#resolveRoute = typeof resolveRoute === 'function' ? resolveRoute : null
    this.#log = log
    this.#token = randomBytes(32).toString('hex')
  }

  #toolsList() {
    const tools = [SEND_FILE_TOOL]
    if (this.#renameSession) tools.push(RENAME_SESSION_TOOL)
    if (this.#buzzUser) tools.push(BUZZ_USER_TOOL)
    return tools
  }

  get port() {
    return this.#port
  }

  async start() {
    if (this.#server) return { port: this.#port }
    this.#server = createServer((req, res) => {
      this.#handle(req, res).catch((err) => {
        this.#log('[outbound-mcp] 未捕获异常', err?.message || err)
        if (!res.headersSent) {
          sendJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: '内部错误' } })
        }
      })
    })
    await new Promise((resolve, reject) => {
      this.#server.once('error', reject)
      this.#server.listen(0, '127.0.0.1', () => {
        this.#server.off('error', reject)
        resolve()
      })
    })
    const addr = this.#server.address()
    this.#port = typeof addr === 'object' && addr ? addr.port : 0
    return { port: this.#port }
  }

  // 全局统一 feishu MCP 配置（所有会话共用同一 URL，避免 agy acp 合并同名不同 URL 产生 feishu_xxxxxxxx 重复工具）。
  mcpServer() {
    if (!this.#port) throw new Error('OutboundMcpServer 尚未启动')
    return {
      name: 'feishu',
      type: 'http',
      url: `http://127.0.0.1:${this.#port}/mcp`,
      headers: { Authorization: `Bearer ${this.#token}` },
    }
  }

  // 为单个飞书会话生成显式绑定 URL 的 MCP 配置（保留给单测或显式路由场景）。
  mcpServerFor(chatOrTarget, appIdArg = '') {
    if (!this.#port) throw new Error('OutboundMcpServer 尚未启动')
    const target = typeof chatOrTarget === 'object' && chatOrTarget !== null
      ? chatOrTarget
      : { chatId: chatOrTarget, appId: appIdArg }
    const chatId = String(target.chatId || '').trim()
    const appId = String(target.appId || '').trim()
    if (!chatId) throw new Error('缺少 chatId')
    const qs = appId
      ? `app=${encodeURIComponent(appId)}&chat=${encodeURIComponent(chatId)}`
      : `chat=${encodeURIComponent(chatId)}`
    return {
      name: 'feishu',
      type: 'http',
      url: `http://127.0.0.1:${this.#port}/mcp?${qs}`,
      headers: { Authorization: `Bearer ${this.#token}` },
    }
  }

  async close() {
    if (!this.#server) return
    const srv = this.#server
    this.#server = null
    this.#port = 0
    await new Promise((resolve) => srv.close(() => resolve()))
  }

  async #handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname !== '/mcp') {
      res.writeHead(404)
      res.end()
      return
    }

    const auth = req.headers.authorization || ''
    if (!safeEqual(auth, `Bearer ${this.#token}`)) {
      sendJson(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: '未授权' } })
      return
    }

    if (req.method === 'GET') {
      // 不提供服务端主动推送 SSE 通道，按 Streamable HTTP 规范返回 405
      res.writeHead(405, { allow: 'POST, DELETE' })
      res.end()
      return
    }

    if (req.method === 'DELETE') {
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE' })
      res.end()
      return
    }

    let msg
    try {
      msg = await readJsonBody(req)
    } catch (err) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } })
      return
    }

    if (!msg || typeof msg !== 'object') {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效请求' } })
      return
    }

    const chatId = url.searchParams.get('chat') || String(req.headers['x-chat-id'] || '')
    const appId = url.searchParams.get('app') || String(req.headers['x-app-id'] || '')
    const ctx = { appId, chatId }

    if (Array.isArray(msg)) {
      const replies = []
      const extraHeaders = {}
      for (const item of msg) {
        const out = await this.#dispatch(item, ctx)
        if (out?.headers) Object.assign(extraHeaders, out.headers)
        if (out?.body) replies.push(out.body)
      }
      if (!replies.length) {
        res.writeHead(202)
        res.end()
        return
      }
      sendJson(res, 200, replies, extraHeaders)
      return
    }

    const out = await this.#dispatch(msg, ctx)
    if (!out?.body) {
      res.writeHead(202)
      res.end()
      return
    }
    sendJson(res, 200, out.body, out.headers || {})
  }

  async #dispatch(msg, ctx) {
    const { appId = '', chatId = '' } = ctx || {}
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined
    const method = msg.method

    // JSON-RPC notification（无 id），静默确认即可
    if (!hasId) return null

    if (method === 'initialize') {
      const clientVer = msg.params?.protocolVersion
      const protocolVersion = typeof clientVer === 'string' && clientVer ? clientVer : DEFAULT_PROTOCOL_VERSION
      return {
        headers: { 'mcp-session-id': randomUUID() },
        body: {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'feishu', version: '1.0.0' },
          },
        },
      }
    }

    if (method === 'ping') {
      return { body: { jsonrpc: '2.0', id: msg.id, result: {} } }
    }

    if (method === 'tools/list') {
      return {
        body: {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: this.#toolsList() },
        },
      }
    }

    if (method === 'tools/call') {
      const toolName = msg.params?.name
      const args = msg.params?.arguments || {}
      const okResult = (text) => ({
        body: {
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: String(text || '已完成') }], isError: false },
        },
      })
      const errResult = (text) => ({
        body: {
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: String(text || '失败') }], isError: true },
        },
      })

      let effAppId = appId
      let effChatId = chatId
      if (this.#resolveRoute) {
        try {
          const resolved = await this.#resolveRoute({
            toolName,
            args,
            ctx: { appId: effAppId, chatId: effChatId },
          })
          if (resolved?.chatId) {
            effChatId = String(resolved.chatId)
            effAppId = String(resolved.appId || effAppId || '')
          }
        } catch (err) {
          this.#log('[outbound] 路由解析异常', toolName, err?.message || err)
        }
      }
      const effCtx = { appId: effAppId, chatId: effChatId }
      const effTag = effAppId ? `${effAppId}::${effChatId}` : effChatId

      if (!effChatId) return errResult('无法确定目标飞书会话，请稍后重试')

      if (toolName === 'send_file') {
        try {
          const result = await this.#sendFile(effChatId, args.file_path, {
            voice: Boolean(args.voice),
            text: String(args.text || ''),
          }, effCtx)
          this.#log('[outbound]', effTag, result)
          return okResult(result || '已发送')
        } catch (err) {
          const message = err?.message || String(err)
          this.#log('[outbound] 发送失败', effTag, args.file_path || '', message)
          return errResult(`发送失败：${message}`)
        }
      }

      if (toolName === 'rename_session' && this.#renameSession) {
        const title = String(args.title || '').trim()
        if (!title) return errResult('会话标题不能为空')
        try {
          const result = await this.#renameSession(effChatId, title, effCtx)
          this.#log('[outbound] rename_session', effTag, title)
          return okResult(result || `会话标题已改为「${title}」`)
        } catch (err) {
          const message = err?.message || String(err)
          this.#log('[outbound] rename_session 失败', effTag, message)
          return errResult(`改名失败：${message}`)
        }
      }

      if (toolName === 'buzz_user' && this.#buzzUser) {
        const text = String(args.text || '').trim() || '任务做完了'
        try {
          const result = await this.#buzzUser(effChatId, text, effCtx)
          this.#log('[outbound] buzz_user', effTag, text)
          return okResult(result || `已加急提醒：${text}`)
        } catch (err) {
          const message = err?.message || String(err)
          this.#log('[outbound] buzz_user 失败', effTag, message)
          return errResult(`加急提醒失败：${message}`)
        }
      }

      return errResult(`未知工具: ${toolName}`)
    }

    return {
      body: {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `未实现的方法: ${method}` },
      },
    }
  }
}
