// 配置读取：.env 优先，进程环境变量兜底。
import { readFileSync, existsSync, accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const HOME = homedir()

function isExecutable(p) {
  try {
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultAgyBin() {
  const localBin = join(HOME, '.local', 'bin', 'agy')
  return isExecutable(localBin) ? localBin : 'agy'
}

export function loadEnvFile(path = join(ROOT, '.env')) {
  if (!existsSync(path)) return {}
  const out = {}
  const txt = readFileSync(path, 'utf8')
  for (const line of txt.split('\n')) {
    const s = line.trim()
    if (!s || s.startsWith('#')) continue
    const i = s.indexOf('=')
    if (i < 0) continue
    const k = s.slice(0, i).trim()
    let v = s.slice(i + 1).trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    out[k] = v
  }
  return out
}

// 解析可选的额外 HTTP/Stdio MCP 注入配置（JSON 数组，通过 MCP_SERVERS_JSON 或 MCP_SERVERS_FILE 提供）。
// agy 全局 ~/.gemini/config/mcp_config.json 会自动生效，此处仅用于按会话动态附加。
export function loadExtraMcpServers({ json = '', file = '' } = {}) {
  let raw = String(json || '').trim()
  if (!raw && file) {
    try {
      raw = readFileSync(file, 'utf8').trim()
    } catch (err) {
      throw new Error(`无法读取 MCP_SERVERS_FILE (${file}): ${err.message}`)
    }
  }
  if (!raw) return []
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`MCP_SERVERS 配置不是合法 JSON: ${err.message}`)
  }
  if (!Array.isArray(parsed)) throw new Error('MCP_SERVERS 必须是 JSON 数组')
  return parsed.filter((s) => s && typeof s === 'object' && s.name)
}

// 解析多 bot 凭据：支持 FEISHU_APP_ID / FEISHU_APP_SECRET（主 bot）及 _2、_3、_4… 后缀。
// 同一编号中 appId 与 appSecret 均为空视为未启用；只配其一或 appId 重复则直接报错。
export function loadBots(file = {}, env = process.env) {
  const hasFilePrimary = Boolean(String(file?.FEISHU_APP_ID || file?.FEISHU_APP_ID_1 || '').trim())
  const get = (k, d = '') => (file[k] !== undefined ? file[k] : (!hasFilePrimary && env[k] !== undefined ? env[k] : d))
  const trim = (k, d = '') => String(get(k, d) ?? '').trim()
  const globalDomain = trim('FEISHU_DOMAIN', '')

  const suffixes = new Set()
  const scanSources = hasFilePrimary ? [file] : [env, file]
  for (const src of scanSources) {
    if (!src || typeof src !== 'object') continue
    for (const k of Object.keys(src)) {
      const m = k.match(/^FEISHU_(?:APP_ID|APP_SECRET|BOT_NAME|DOMAIN)_([2-9]|[1-9]\d+)$/)
      if (m) suffixes.add(Number(m[1]))
    }
  }

  const bots = []
  const seen = new Set()
  const pushBot = (index, appId, appSecret, name, domain) => {
    if (!appId && !appSecret) return
    const tag = index === 1 ? '' : `_${index}`
    if (!appId) throw new Error(`bot #${index} 缺少 FEISHU_APP_ID${tag}`)
    if (!appSecret) throw new Error(`bot #${index} 缺少 FEISHU_APP_SECRET${tag}`)
    if (seen.has(appId)) throw new Error(`重复的飞书应用配置: ${appId}`)
    seen.add(appId)
    bots.push({
      index,
      appId,
      appSecret,
      name,
      domain: domain || globalDomain,
      isPrimary: bots.length === 0,
    })
  }

  // 主 bot（优先不带后缀的键，兼容仅配 _1 的写法）
  pushBot(
    1,
    trim('FEISHU_APP_ID') || trim('FEISHU_APP_ID_1'),
    trim('FEISHU_APP_SECRET') || trim('FEISHU_APP_SECRET_1'),
    trim('FEISHU_BOT_NAME') || trim('FEISHU_BOT_NAME_1'),
    trim('FEISHU_DOMAIN') || trim('FEISHU_DOMAIN_1'),
  )

  for (const n of [...suffixes].sort((a, b) => a - b)) {
    pushBot(
      n,
      trim(`FEISHU_APP_ID_${n}`),
      trim(`FEISHU_APP_SECRET_${n}`),
      trim(`FEISHU_BOT_NAME_${n}`),
      trim(`FEISHU_DOMAIN_${n}`),
    )
  }

  return bots
}

export function loadConfig({ envFile, env = process.env } = {}) {
  const file = envFile !== undefined ? envFile : loadEnvFile()
  // 项目 .env 优先于继承来的进程环境变量，避免同机其他飞书应用变量顶掉本桥凭据。
  const get = (k, d) => (file[k] !== undefined ? file[k] : env[k] !== undefined ? env[k] : d)
  const bots = loadBots(file, env)
  const primary = bots[0] || null
  const rawMax = get('MAX_SESSIONS', '')
  const maxSessions = rawMax !== '' && Number.isFinite(Number(rawMax))
    ? Number(rawMax)
    : Math.max(3, bots.length)
  const enableMcp = get('ENABLE_MCP', '1') !== '0'
  const extraMcpServers = enableMcp
    ? loadExtraMcpServers({ json: get('MCP_SERVERS_JSON', ''), file: get('MCP_SERVERS_FILE', '') })
    : []

  return {
    root: ROOT,
    bots,
    appId: primary?.appId || '',
    appSecret: primary?.appSecret || '',
    domain: primary?.domain || get('FEISHU_DOMAIN', ''),
    agyBin: get('AGY_BIN', defaultAgyBin()),
    agyCwd: get('AGY_CWD', HOME),
    enableMcp,
    extraMcpServers,
    maxSessions,
    progressDebounceMs: Number(get('PROGRESS_DEBOUNCE_MS', '300')),
    idleMs: Number(get('IDLE_MS', String(30 * 60 * 1000))),
    approvalTimeoutMs: Number(get('APPROVAL_TIMEOUT_MS', String(10 * 60 * 1000))),
    askTimeoutMs: Number(get('ASK_TIMEOUT_MS', String(10 * 60 * 1000))),
    cardTtlMs: Number(get('CARD_TTL_MS', String(10 * 60 * 1000))),
    waitBuzzMs: Number(get('WAIT_BUZZ_MS', String(2 * 60 * 1000))),
    longBuzzMs: Number(get('LONG_BUZZ_MS', String(5 * 60 * 1000))),
    burstWaitMs: Number(get('BURST_WAIT_MS', '1500')),
    stateFile: get('STATE_FILE', join(ROOT, 'logs', 'sessions.json')),
    continueFile: get('CONTINUE_FILE', join(ROOT, 'logs', 'restart-continue.json')),
    logDir: get('LOG_DIR', join(ROOT, 'logs')),
    inboxDir: get('INBOX_DIR', join(ROOT, 'logs', 'inbox')),
    transcribeMcpUrl: String(get('TRANSCRIBE_MCP_URL', '') || '').trim(),
    transcribeMcpToken: String(get('TRANSCRIBE_MCP_TOKEN', '') || '').trim(),
    transcribeMcpTool: String(get('TRANSCRIBE_MCP_TOOL', 'transcribe_audio') || 'transcribe_audio').trim(),
  }
}
