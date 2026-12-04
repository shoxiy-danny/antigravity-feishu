// 单实例锁：同一时刻只允许一个桥进程。
// 用 O_EXCL 建文件；文件里存 PID 和启动时间，判断持有者是否还活着。
// 注意：锁只管"桥"自己，agy 子进程由 systemd 的 cgroup 一起杀（KillMode=control-group）。
import { openSync, readFileSync, writeSync, closeSync, unlinkSync, existsSync, mkdirSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { dirname } from 'node:path'

export class SingleInstance {
  #path
  #held = false

  constructor(path) {
    this.#path = path
  }

  get path() {
    return this.#path
  }

  // 返回 { ok: true } 或 { ok: false, holder }
  acquire() {
    mkdirSync(dirname(this.#path), { recursive: true })

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.#path, 'wx')
        writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
        closeSync(fd)
        this.#held = true
        this.#installExitHooks()
        return { ok: true }
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
      }

      // 文件已存在，看持有者死没死
      const holder = this.#read()
      if (holder && this.#isAlive(holder.pid)) {
        return { ok: false, holder }
      }
      // 陈旧锁：进程已不在，清掉重试一次
      try { unlinkSync(this.#path) } catch {}
    }
    return { ok: false, holder: this.#read() }
  }

  #read() {
    try {
      if (!existsSync(this.#path)) return null
      return JSON.parse(readFileSync(this.#path, 'utf8'))
    } catch {
      return null
    }
  }

  // 只判存在，不判是不是自己：同 PID 复用不会发生，因为我们是新进程
  #isAlive(pid) {
    if (!pid || pid === process.pid) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      return err.code === 'EPERM'
    }
  }

  #installExitHooks() {
    const release = () => this.release()
    process.once('exit', release)
    process.once('SIGINT', () => { release(); process.exit(0) })
    process.once('SIGTERM', () => { release(); process.exit(0) })
  }

  release() {
    if (!this.#held) return
    this.#held = false
    try {
      const holder = this.#read()
      if (!holder || holder.pid === process.pid) unlinkSync(this.#path)
    } catch {}
  }
}

// 上一条桥被 SIGKILL 时，agy 子进程会变成孤儿（PPID=1）继续占着内存和凭据。
// systemd 的 cgroup 会一起杀，但手工启动时没这层保护，所以启动时清一遍。
// 只认命令行为 "<agy> acp --stdio" 且 PPID=1 的，不碰 TUI（命令行只有 agy）。
export function reapOrphanAgyChildren(agyBin, log = () => {}) {
  let out = ''
  try {
    out = execSync('ps -eo pid,ppid,args', { encoding: 'utf8' })
  } catch {
    return []
  }
  const killed = []
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    if (!m) continue
    const [, pid, ppid, args] = m
    if (ppid !== '1') continue
    const trimmed = args.trim()
    const want = `${agyBin} acp --stdio`
    const isAgyAcp = trimmed === want
      || trimmed === 'agy acp --stdio'
      || trimmed.endsWith('/agy acp --stdio')
    if (!isAgyAcp) continue
    try {
      process.kill(Number(pid), 'SIGTERM')
      killed.push(Number(pid))
      log(`[reap] 清理孤儿 agy 子进程 pid=${pid}`)
    } catch (err) {
      log(`[reap] 清理失败 pid=${pid} ${err.message}`)
    }
  }
  return killed
}
