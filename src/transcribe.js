// 可选的语音转写 Streamable HTTP MCP 客户端（因为 ACP 协议暂不支持直接传入 audio 块）。
// 走标准 MCP：initialize → notifications/initialized → tools/call。
// 本机回环地址直传本地绝对路径；远程地址自动携带 Bearer 并先 POST /files 上传音频再转写。
// 响应兼容 JSON 与 SSE 两种格式。
import { readFileSync } from 'node:fs'
import { basename, extname } from 'node:path'

const TIMEOUT_MS = 60000

export function isLoopbackUrl(raw) {
  try {
    const host = new URL(raw).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return true
  }
}

function parseBody(text, contentType) {
  const raw = String(text || '').trim()
  if (!raw) return null
  if (!String(contentType).includes('text/event-stream')) {
    try {
      return JSON.parse(raw)
    } catch {
      return null
    }
  }
  let last = null
  for (const line of raw.split('\n')) {
    const s = line.trim()
    if (!s.startsWith('data:')) continue
    const payload = s.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      last = JSON.parse(payload)
    } catch {}
  }
  return last
}

export class TranscribeMcpClient {
  #url
  #token
  #toolName
  #sid = null

  constructor({ url, token = '', toolName = 'transcribe_audio' }) {
    if (!url) throw new Error('缺少语音转写 MCP 地址')
    this.#url = url
    this.#token = String(token || '').trim()
    this.#toolName = String(toolName || 'transcribe_audio').trim()
  }

  #authHeaders() {
    return this.#token ? { authorization: `Bearer ${this.#token}` } : {}
  }

  async #post(body) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.#authHeaders(),
    }
    if (this.#sid) headers['mcp-session-id'] = this.#sid
    const res = await fetch(this.#url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const sid = res.headers.get('mcp-session-id')
    if (sid) this.#sid = sid
    const text = await res.text()
    return { ok: res.ok, status: res.status, json: parseBody(text, res.headers.get('content-type')) }
  }

  async #handshake() {
    if (this.#sid) return
    const init = await this.#post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'antigravity-feishu', version: '1' },
      },
    })
    if (!init.ok) throw new Error(`语音转写 MCP 握手失败（HTTP ${init.status}）`)
    if (init.json?.error) throw new Error(`语音转写 MCP 握手失败：${init.json.error.message}`)
    await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' })
  }

  // 远程服务无法直读本机盘，先上传到同前缀 /files 端点取远端路径
  async uploadFile(filePath) {
    const buf = readFileSync(filePath)
    const name = basename(filePath)
    const ext = extname(name).slice(1).toLowerCase()
    const uploadUrl = new URL('files', this.#url)
    if (ext) uploadUrl.searchParams.set('ext', ext)
    const res = await fetch(uploadUrl.toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-filename': name,
        ...this.#authHeaders(),
      },
      body: buf,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const text = await res.text()
    const json = parseBody(text, res.headers.get('content-type'))
    if (!res.ok || !json?.path) {
      throw new Error(`语音文件上传失败（HTTP ${res.status}）${json?.error?.message ? `：${json.error.message}` : ''}`)
    }
    return json.path
  }

  async callTool(name, args) {
    await this.#handshake()
    const res = await this.#post({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: args },
    })
    const err = res.json?.error
    if (err) throw new Error(`${name} 失败：${err.message}`)
    const result = res.json?.result
    if (!result) throw new Error(`${name} 无返回（HTTP ${res.status}）`)
    const out = (result.content || [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n')
      .trim()
    if (result.isError) throw new Error(out || `${name} 返回错误`)
    return out
  }

  async transcribe(filePath) {
    const targetPath = isLoopbackUrl(this.#url) ? filePath : await this.uploadFile(filePath)
    const out = await this.callTool(this.#toolName, { file_path: targetPath })
    return normalizeTranscript(out)
  }

  reset() {
    this.#sid = null
  }
}

function normalizeTranscript(out) {
  const text = String(out ?? '').trim()
  if (!text) return ''
  if (!text.startsWith('{') && !text.startsWith('[')) return text
  try {
    const data = JSON.parse(text)
    const hit = data?.text ?? data?.transcript ?? data?.result ?? data?.data?.text
    if (typeof hit === 'string') return hit.trim()
  } catch {}
  return text
}
