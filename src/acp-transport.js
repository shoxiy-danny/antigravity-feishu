// ACP stdio 传输层：拉 acy acp --stdio 子进程，按行收发 JSON-RPC 2.0。
// 三类消息必须分清，混了就会卡死：
//   response       有 id、无 method  —— 我发出去的请求的回包
//   clientRequest  有 id、有 method  —— 服务器反过来要我处理（权限、文件读写）
//   notification   无 id、有 method  —— 单向通知，不用回
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'

export class AcpTransport extends EventEmitter {
  #proc = null
  #buf = ''
  #seq = 0
  #pending = new Map()
  #closed = false

  constructor({ bin = 'agy', args = ['acp', '--stdio'], cwd, env } = {}) {
    super()
    this.bin = bin
    this.args = args
    this.cwd = cwd
    this.env = env
  }

  start() {
    if (this.#proc) return this
    this.#closed = false
    this.#buf = ''
    const proc = spawn(this.bin, this.args, {
      cwd: this.cwd,
      env: this.env ? { ...process.env, ...this.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.#proc = proc
    proc.stdin.on('error', (err) => this.emit('error', err))
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (d) => this.#onData(d))
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (d) => this.emit('stderr', d))
    proc.on('exit', (code, signal) => {
      if (this.#proc === proc) this.#proc = null
      this.#closed = true
      for (const { reject, timer } of this.#pending.values()) {
        clearTimeout(timer)
        reject(new Error(`agy 进程退出 code=${code} signal=${signal}`))
      }
      this.#pending.clear()
      this.emit('exit', { code, signal })
    })
    proc.on('error', (err) => this.emit('error', err))
    return this
  }

  get pid() {
    return this.#proc?.pid
  }

  #onData(chunk) {
    this.#buf += chunk
    let i
    while ((i = this.#buf.indexOf('\n')) >= 0) {
      const line = this.#buf.slice(0, i).trim()
      this.#buf = this.#buf.slice(i + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        this.emit('badline', line)
        continue
      }
      this.#dispatch(msg)
    }
  }

  #dispatch(msg) {
    if (msg.method && msg.id !== undefined) {
      // 服务器要我处理；上层必须 respond，否则对方一直等
      this.emit('clientRequest', msg)
      return
    }
    if (msg.id !== undefined) {
      const waiter = this.#pending.get(msg.id)
      if (!waiter) return
      this.#pending.delete(msg.id)
      clearTimeout(waiter.timer)
      if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message || 'ACP error'), { code: msg.error.code, data: msg.error.data }))
      else waiter.resolve(msg.result)
      return
    }
    if (msg.method) this.emit('notification', msg)
  }

  request(method, params, { timeout = 0 } = {}) {
    if (this.#closed) return Promise.reject(new Error('transport 已关闭'))
    const id = ++this.#seq
    return new Promise((resolve, reject) => {
      const timer = timeout > 0
        ? setTimeout(() => {
            this.#pending.delete(id)
            const e = new Error(`请求超时: ${method} (${timeout}ms)`)
            e.code = 'ETIMEDOUT'
            reject(e)
          }, timeout)
        : null
      this.#pending.set(id, { resolve, reject, timer })
      if (!this.#write({ jsonrpc: '2.0', id, method, params })) {
        this.#pending.delete(id)
        clearTimeout(timer)
        reject(new Error('transport 不可写'))
      }
    })
  }

  respond(id, result) {
    this.#write({ jsonrpc: '2.0', id, result })
  }

  respondError(id, code, message) {
    this.#write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  notify(method, params) {
    this.#write({ jsonrpc: '2.0', method, params })
  }

  #write(obj) {
    if (this.#closed || !this.#proc?.stdin.writable) return false
    this.#proc.stdin.write(JSON.stringify(obj) + '\n')
    return true
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    const proc = this.#proc
    this.#proc = null
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer)
      reject(new Error('transport 已关闭'))
    }
    this.#pending.clear()
    try {
      proc?.stdin.end()
      proc?.kill('SIGTERM')
    } catch {}
  }
}
