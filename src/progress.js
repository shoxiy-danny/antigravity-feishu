// 进度折叠卡 + 正文分流状态机（适配 ACP session/update）。
//
// 核心规则：
//   1. 进度卡与正文彻底分开：工具和 Thinking 聚在灰色 2.0 折叠面板里，原地 editCard 更新；
//      正文攒完一步发无抬头普通 2.0 卡，整轮结束发/升绿头 Done · 别名卡。
//   2. 同一 toolCallId 无论推送多少次状态更新，只占一行、原地改状态，绝不重复追行。
//   3. 过程正文发出后把旧进度卡压到上方：标 moved=true，下一批工具先定格旧卡再另开新卡接在正文下方。
//   4. 晚到的结果通过 doneCards（保留 6 张）回改原卡对应行。
//   5. 单会话新建消息经 sendChain 串行，保证进度卡与正文卡在飞书时间线上绝不乱序。

const DEFAULT_DEBOUNCE_MS = 300
const MAX_PANEL_LINES = 24
const MAX_DONE_CARDS = 6
const ASK_INLINE_PROSE_MAX = 2500

const TOOL_NAME_MAP = {
  run_command: 'Bash',
  bash: 'Bash',
  read_file: 'Read',
  read: 'Read',
  write_file: 'Write',
  write: 'Write',
  edit_file: 'Edit',
  edit: 'Edit',
  search_web: 'Search',
  manage_task: 'Task',
  invoke_subagent: 'Subagent',
  define_subagent: 'Subagent',
  manage_subagents: 'Subagent',
  send_message: 'Message',
  schedule: 'Schedule',
  run_workflow: 'Workflow',
  ask_question: 'Ask',
  update_steps: 'Steps',
  swarm: 'Swarm',
  call_mcp_tool: 'MCP',
  list_resources: 'Resources',
  read_resource: 'Resource',
}

function cap(s) {
  const t = String(s || 'tool')
  return t.charAt(0).toUpperCase() + t.slice(1)
}

// 将 agy 原始工具名映射为紧凑可读的英文短名，并剥掉多会话 MCP 的 hash 后缀。
export function toolDisplayName(rawName) {
  const name = String(rawName || 'tool').trim()
  if (!name) return 'Tool'
  if (TOOL_NAME_MAP[name]) return TOOL_NAME_MAP[name]
  if (/^mcp_feishu_(?:[0-9a-f]{6,8}_)?send_file$/i.test(name)) return 'SendFile'
  if (/^mcp_feishu_(?:[0-9a-f]{6,8}_)?rename_session$/i.test(name)) return 'Rename'
  if (/^mcp_feishu_(?:[0-9a-f]{6,8}_)?buzz_user$/i.test(name)) return 'Buzz'

  // 通用 MCP：先剥 6~8 位十六进制实例 hash（如 mcp_feishu_4d581be5_send_file）
  const hashedMcp = name.match(/^mcp_([a-z0-9-]+?)_[0-9a-f]{6,8}_(.+)$/i)
  if (hashedMcp) {
    return `${cap(hashedMcp[1])}:${hashedMcp[2]}`
  }
  const plainMcp = name.match(/^mcp_([a-z0-9-]+?)_(.+)$/i)
  if (plainMcp) {
    return `${cap(plainMcp[1])}:${plainMcp[2]}`
  }
  return cap(name)
}

function stripCdPrefix(cmd) {
  return String(cmd || '').replace(/^(?:cd\s+[^&;|]+\s*(?:&&|;)\s*)+/i, '').trim()
}

export function shortPath(p) {
  const raw = String(p || '').trim()
  if (!raw) return ''
  const home = String(process.env.HOME || '').replace(/\/+$/, '')
  const rel = home && (raw === home || raw.startsWith(`${home}/`))
    ? `~${raw.slice(home.length)}`
    : raw
  if (rel.length <= 52) return rel
  const parts = rel.split('/')
  return `…/${parts.slice(-2).join('/')}`
}

export function summarizeCommand(raw) {
  const cmd = stripCdPrefix(raw)
  if (!cmd) return ''

  // heredoc（如 python3 - <<'PY'）取脚本体第一句有效代码
  const heredocHead = cmd.match(/^([^\n]*)<<-?\s*['"]?(\w+)['"]?/)
  if (heredocHead) {
    const before = heredocHead[1].trim().replace(/[-\s]+$/, '')
    const body = cmd.split('\n').slice(1)
    const firstCode = body
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && l !== heredocHead[2])
    const line = firstCode ? `${before} ${firstCode}`.trim() : before
    return line.length > 64 ? `${line.slice(0, 61)}…` : line
  }

  const firstLine = cmd.split('\n')[0].trim()
  const segs = firstLine.split(/&&|;|\|\|/).map((x) => x.trim()).filter(Boolean)
  const real = segs.find((x) => !/^(set|export|source|\.|cd)\b/.test(x)) || segs[0] || ''
  const one = real || firstLine
  return one.length > 64 ? `${one.slice(0, 61)}…` : one
}

function clipOneLine(s, max = 56) {
  const one = String(s || '').split('\n')[0].trim()
  if (!one) return ''
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

// 按工具类型提取一句话摘要（动词 + 目标），兼容 agy 大写驼峰参数与通用小写参数。
export function detailOf(name, rawArgs, title = '') {
  let args = rawArgs
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = {} }
  }
  if (!args || typeof args !== 'object') args = {}

  const filePath = args.Path || args.file_path || args.path || args.ScriptPath
  const cmd = args.CommandLine || args.command
  const raw = String(name || '')

  if (raw === 'run_command' || raw === 'bash') {
    return summarizeCommand(cmd || title || '')
  }
  if (raw === 'read_file' || raw === 'write_file' || raw === 'edit_file' || raw === 'read' || raw === 'write' || raw === 'edit') {
    return typeof filePath === 'string' ? shortPath(filePath) : clipOneLine(title)
  }
  if (raw === 'search_web') {
    return clipOneLine(args.query || title)
  }
  if (raw === 'manage_task') {
    return clipOneLine([args.Action, args.TaskId].filter(Boolean).join(' ') || title)
  }
  if (raw === 'invoke_subagent' || raw === 'define_subagent' || raw === 'manage_subagents') {
    return clipOneLine(args.Role || args.Name || args.Action || title)
  }
  if (raw === 'ask_question') {
    const q = Array.isArray(args.questions) ? args.questions[0]?.question : ''
    return clipOneLine(q || title)
  }
  if (raw === 'update_steps') {
    const steps = Array.isArray(args.steps) ? args.steps : []
    const cur = steps.find((x) => x?.status === 'in_progress')
    if (cur?.title) return clipOneLine(cur.title)
    return steps.length ? `${steps.length} steps` : ''
  }
  if (raw === 'schedule') {
    return clipOneLine(args.CronExpression || (args.DurationSeconds ? `${args.DurationSeconds}s` : '') || title)
  }
  if (raw === 'run_workflow') {
    return clipOneLine(args.Description || (args.ScriptPath ? shortPath(args.ScriptPath) : '') || title)
  }
  if (/^mcp_feishu_(?:[0-9a-f]{6,8}_)?send_file$/i.test(raw) || raw === 'send_file') {
    return typeof filePath === 'string' ? shortPath(filePath) : ''
  }
  if (/^mcp_feishu_(?:[0-9a-f]{6,8}_)?rename_session$/i.test(raw) || raw === 'rename_session') {
    return clipOneLine(args.title || title)
  }
  if (/^mcp_feishu_(?:[0-9a-f]{6,8}_)?buzz_user$/i.test(raw) || raw === 'buzz_user') {
    return clipOneLine(args.text || title)
  }
  if (raw === 'call_mcp_tool') {
    return clipOneLine([args.ServerName, args.ToolName].filter(Boolean).join('/') || title)
  }

  // 通用兜底（含外部 HTTP/Stdio MCP 工具）
  if (typeof cmd === 'string' && cmd.trim()) return summarizeCommand(cmd)
  if (typeof filePath === 'string' && filePath.trim()) return shortPath(filePath)
  const q = args.query || args.url || args.pattern || args.filename || args.doc_id || args.toolSummary || args.project
  if (typeof q === 'string' && q.trim()) return clipOneLine(q)
  if (title && title !== raw) return clipOneLine(title)
  return ''
}

// 折叠面板标题：`[g4n-12%] Bash...(5)`，全跑完则定格 `[g4n-12%] Done (5)`。
export function panelHeading(rows, head) {
  if (!rows || rows.length === 0) return ''
  const total = rows.length
  const running = rows.filter((row) => row.status === 'running')
  if (running.length === 0) return `${head} Done (${total})`
  const last = running[running.length - 1]
  const name = cap(last.name || 'tool')
  if (running.length > 1) return `${head} ${name} +${running.length - 1}...(${total})`
  return `${head} ${name}...(${total})`
}

// 面板内明细行：行首 U+2022 彩色圆点（仅限折叠面板内使用 <font color>）。
export function toolLine(row) {
  const failed = row.status === 'failed'
  const running = row.status === 'running'
  const mark = running ? 'Running' : failed ? 'Failed' : 'Completed'
  const color = running ? 'blue' : failed ? 'red' : 'green'
  const detail = row.detail ? ` · ${row.detail}` : ''
  const name = cap(row.name || 'tool')
  return `<font color='${color}'>•</font> ${mark} · ${name}${detail}`
}

function extractOutputTexts(update) {
  const parts = []
  const rawOut = update?.rawOutput
  if (typeof rawOut === 'string') parts.push(rawOut)
  else if (rawOut && typeof rawOut === 'object') {
    if (typeof rawOut.output === 'string') parts.push(rawOut.output)
    if (typeof rawOut.stderr === 'string') parts.push(rawOut.stderr)
    if (typeof rawOut.error === 'string') parts.push(rawOut.error)
  }
  const content = update?.content
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block) continue
      if (typeof block.text === 'string') parts.push(block.text)
      if (typeof block.content?.text === 'string') parts.push(block.content.text)
    }
  }
  return parts.join('\n')
}

const NON_SHELL_TEXT_TOOLS = new Set(['read_file', 'read', 'write_file', 'write', 'edit_file', 'edit'])

// agy 对非零退出码仍可能返回 status='completed'，必须综合四类信号判定失败。
export function isToolFailed(update, fallbackName = '') {
  const status = String(update?.status || '').toLowerCase()
  if (status === 'failed' || status === 'error' || status === 'cancelled' || status === 'rejected') {
    return true
  }
  const rawOut = update?.rawOutput
  if (rawOut && typeof rawOut === 'object') {
    if (rawOut.isError === true || Boolean(rawOut.error)) return true
    if (typeof rawOut.exit_code === 'number' && rawOut.exit_code !== 0) return true
    if (typeof rawOut.exitCode === 'number' && rawOut.exitCode !== 0) return true
  }
  if (update?.isError === true || Boolean(update?.error)) return true
  const toolName = String(update?.name || update?.kind || fallbackName || '').toLowerCase()
  if (toolName && NON_SHELL_TEXT_TOOLS.has(toolName)) return false
  const text = extractOutputTexts(update)
  if (!text) return false
  return /Command exited with code (?!0\b)\d+|\[exit code: (?!0\])\d+\]|\[timed out after \d+ms\]|\[killed by signal:/i.test(text)
}

export function createProgressTracker({
  lark,
  larkOf,
  chatIdOf,
  aliasOf,
  effortOf,
  contextPctOf,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  log = () => {},
} = {}) {
  const resolveLark = (key) => (typeof larkOf === 'function' ? larkOf(key) : null) || lark
  const resolveChatId = (key) => (typeof chatIdOf === 'function' ? chatIdOf(key) : key)
  const cards = new Map()      // routeKey -> 当前活跃进度卡状态
  const doneCards = new Map()  // routeKey -> 已定格旧进度卡（最多 6 张）
  const prose = new Map()      // routeKey -> { text }
  const stashedAskProse = new Map() // routeKey -> { text }（紧贴 ask_question 前攒好的正文，待写入提问卡顶部）
  const finalProse = new Map() // routeKey -> { pending, turn }
  const sendChains = new Map() // routeKey -> Promise（新建消息保序链）
  const turns = new Map()      // routeKey -> 当前轮次号
  const turnHasTools = new Map()

  function newCardState() {
    return {
      msgId: null,
      lastEditAt: 0,
      lastPct: null,
      rows: [],
      timer: null,
      dirty: false,
      version: 0,
      painted: 0,
      settled: null,
      settledPainted: false,
      head: '',
      moved: false,
    }
  }

  function stateOf(chatId) {
    let s = cards.get(chatId)
    if (!s) {
      s = newCardState()
      cards.set(chatId, s)
    }
    return s
  }

  // 单会话新建消息串行化，避免过程正文与下一张进度卡并发 create 导致飞书乱序。
  function enqueueCreate(chatId, fn) {
    const prev = sendChains.get(chatId) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    sendChains.set(chatId, next.catch(() => {}))
    return next
  }

  function prefix(chatId, s = cards.get(chatId)) {
    const alias = aliasOf?.(chatId) || 'agy'
    const effort = String(effortOf?.(chatId) || '').trim()
    const pct = contextPctOf?.(chatId)
    const validPct = typeof pct === 'number' && Number.isFinite(pct) && pct >= 0
      ? Math.max(0, Math.min(100, Math.round(pct)))
      : null
    if (s && validPct !== null) s.lastPct = validPct
    const shown = validPct ?? s?.lastPct ?? null
    const parts = [alias]
    if (effort) parts.push(effort)
    if (shown !== null) parts.push(`${shown}%`)
    return `[${parts.join('-')}]`
  }

  function cardOf(rows, label) {
    return { lines: rows.slice(-MAX_PANEL_LINES).map(toolLine), label }
  }

  function bump(s) {
    s.version += 1
  }

  function schedule(chatId, s) {
    if (!s || s.timer || s.settled) return
    s.timer = setTimeout(() => {
      s.timer = null
      if (s.dirty && !s.settled) paint(chatId, s, { force: true })
    }, debounceMs)
    s.timer.unref?.()
  }

  function settleCard(chatId, s, id) {
    if (!id || s.settledPainted) return
    s.settledPainted = true
    const kind = s.settled || 'done'
    const rows = s.rows.map((row) => (row.status === 'running'
      ? { ...row, status: kind === 'fail' ? 'failed' : 'completed' }
      : row))
    s.rows = rows
    const head = s.head || prefix(chatId, s)
    const label = `${head} ${kind === 'fail' ? 'Failed' : 'Done'} (${rows.length})`
    const history = doneCards.get(chatId) || []
    history.push({ msgId: id, rows, head, kind })
    if (history.length > MAX_DONE_CARDS) history.shift()
    doneCards.set(chatId, history)
    const bridge = resolveLark(chatId)
    if (!bridge) return
    void bridge.editCard(id, bridge.progressCard(cardOf(rows, label))).catch((err) => {
      log('[progress] settle edit 失败', err?.message || err)
    })
  }

  function paint(chatId, s = cards.get(chatId), { force = false } = {}) {
    if (!s || s.settled || s.rows.length === 0) return
    const bridge = resolveLark(chatId)
    if (!bridge) return
    if (!force && debounceMs > 0) {
      const now = Date.now()
      if (now - s.lastEditAt < debounceMs) {
        s.dirty = true
        schedule(chatId, s)
        return
      }
    }
    s.dirty = false
    s.lastEditAt = Date.now()
    s.painted = s.version
    const label = panelHeading(s.rows, prefix(chatId, s))
    const card = bridge.progressCard(cardOf(s.rows, label))

    if (s.msgId && s.msgId !== 'pending') {
      void bridge.editCard(s.msgId, card).catch((err) => {
        log('[progress] edit 失败', err?.message || err)
      })
      return
    }
    if (s.msgId === 'pending') return
    s.msgId = 'pending'
    const rawChatId = resolveChatId(chatId)
    void enqueueCreate(chatId, () => bridge.sendCard(rawChatId, card))
      .then((id) => {
        s.msgId = id || null
        if (!id) return
        if (s.settled) settleCard(chatId, s, id)
        else if (s.painted !== s.version) paint(chatId, s, { force: true })
      })
      .catch((err) => {
        s.msgId = null
        log('[progress] create 失败', err?.message || err)
      })
  }

  function finish(chatId, kind = 'done') {
    const s = cards.get(chatId)
    if (!s) return
    const head = prefix(chatId, s)
    cards.delete(chatId)
    if (s.timer) {
      clearTimeout(s.timer)
      s.timer = null
    }
    s.dirty = false
    s.settled = kind
    s.head = head
    if (s.rows.length === 0) return
    // 卡还在路上：落地回调见到 s.settled 会立刻调用 settleCard
    if (!s.msgId || s.msgId === 'pending') return
    settleCard(chatId, s, s.msgId)
  }

  // 过程正文发出后把旧进度卡压在上方：旧卡摘出并定格，新记录开一张全新进度卡接在正文下面。
  function migrateIfMoved(chatId) {
    const s = cards.get(chatId)
    if (!s || !s.moved) return
    finish(chatId, 'done')
  }

  function takeProse(chatId) {
    const p = prose.get(chatId)
    if (!p) return ''
    prose.delete(chatId)
    return p.text.trim()
  }

  function takeStashedAskProse(chatId) {
    const s = stashedAskProse.get(chatId)
    if (!s) return ''
    stashedAskProse.delete(chatId)
    return s.text.trim()
  }

  // 把未消费的提问前暂存正文归还到 prose 头部，防止异常未触发 elicitation 时丢字
  function restoreStashedAskProse(chatId) {
    const stashed = takeStashedAskProse(chatId)
    if (!stashed) return
    const cur = prose.get(chatId)
    if (cur && cur.text.trim()) {
      cur.text = `${stashed}\n\n${cur.text}`
    } else {
      prose.set(chatId, { text: stashed })
    }
  }

  function flushProseBody(chatId, body) {
    const text = String(body || '').trim()
    if (!text) return null
    const alias = aliasOf?.(chatId) || 'agy'
    const turn = turns.get(chatId) || 0
    const live = cards.get(chatId)
    // 只要进度卡已经发出或正在排队发出（pending 且有行），正文就会落在它下方
    if (live && (live.msgId || live.rows.length > 0)) {
      live.moved = true
    }
    const bridge = resolveLark(chatId)
    const rawChatId = resolveChatId(chatId)
    const sent = enqueueCreate(chatId, () => bridge.sendTextCard(rawChatId, text))
      .then((msgId) => (msgId ? { msgId, text, alias } : null))
      .catch((err) => {
        log('[progress] 过程正文发送失败', err?.message || err)
        return null
      })
    finalProse.set(chatId, { pending: sent, turn })
    return sent
  }

  // 将当前已攒好的过程正文作为无抬头普通卡发出，并给活跃进度卡打 moved 标记。
  function flushProse(chatId) {
    return flushProseBody(chatId, takeProse(chatId))
  }

  function pushThinking(chatId, { name = 'thinking', detail = '' } = {}) {
    migrateIfMoved(chatId)
    const s = stateOf(chatId)
    const last = s.rows[s.rows.length - 1]
    if (last && last.kind === 'thinking' && last.status === 'running') return
    s.rows.push({ kind: 'thinking', callId: '', name, detail, status: 'running' })
    bump(s)
    paint(chatId, s)
  }

  function findRowIn(s, callId) {
    if (!s || !callId) return null
    return s.rows.find((row) => row.callId && row.callId === callId) || null
  }

  function settleTool(chatId, callId, failed, { force = false } = {}) {
    if (!callId) return false
    const status = failed ? 'failed' : 'completed'
    const live = cards.get(chatId)
    const liveRow = findRowIn(live, callId)
    if (liveRow) {
      if (liveRow.status === status) return true
      liveRow.status = status
      bump(live)
      paint(chatId, live, { force })
      return true
    }
    for (const entry of doneCards.get(chatId) || []) {
      const row = entry.rows.find((r) => r.callId && r.callId === callId)
      if (!row) continue
      if (row.status === status) return true
      row.status = status
      const suffix = entry.kind === 'fail' ? 'Failed' : 'Done'
      const label = `${entry.head} ${suffix} (${entry.rows.length})`
      const bridge = resolveLark(chatId)
      if (!bridge) return true
      void bridge.editCard(entry.msgId, bridge.progressCard(cardOf(entry.rows, label))).catch((err) => {
        log('[progress] 晚到结果回改失败', err?.message || err)
      })
      return true
    }
    return false
  }

  return {
    // 新一轮开始（拿到并发槽、发起 acp.prompt 之前调用）
    onTurnStart(chatId, { label, detail } = {}) {
      const nextTurn = (turns.get(chatId) || 0) + 1
      turns.set(chatId, nextTurn)
      turnHasTools.set(chatId, false)
      // 清理上一轮账本
      const prevCard = cards.get(chatId)
      if (prevCard) finish(chatId, 'done')
      doneCards.delete(chatId)
      prose.delete(chatId)
      stashedAskProse.delete(chatId)
      finalProse.delete(chatId)
      pushThinking(chatId, { name: label || 'thinking', detail: detail || '' })
      return nextTurn
    },

    onThoughtChunk(chatId) {
      restoreStashedAskProse(chatId)
      if (prose.get(chatId)?.text?.trim()) flushProse(chatId)
      pushThinking(chatId)
    },

    onMessageChunk(chatId, text) {
      if (typeof text !== 'string' || !text) return
      let p = prose.get(chatId)
      if (!p) {
        p = { text: '' }
        prose.set(chatId, p)
      }
      p.text += text
    },

    onToolCall(chatId, update) {
      const rawName = String(update?.name || update?.kind || 'tool')
      if (rawName === 'ask_question') {
        // 紧贴提问前的正文先暂存，留给随后的 elicitation 提问卡内嵌（超长则先发独立正文卡防乱序）
        const pendingBody = takeProse(chatId)
        if (pendingBody) {
          const prev = takeStashedAskProse(chatId)
          const combined = prev ? `${prev}\n\n${pendingBody}` : pendingBody
          if (combined.length <= ASK_INLINE_PROSE_MAX) {
            stashedAskProse.set(chatId, { text: combined })
          } else {
            flushProseBody(chatId, combined)
          }
        }
      } else {
        restoreStashedAskProse(chatId)
        if (prose.get(chatId)?.text?.trim()) flushProse(chatId)
      }
      migrateIfMoved(chatId)
      turnHasTools.set(chatId, true)
      const s = stateOf(chatId)
      for (const row of s.rows) {
        if (row.kind === 'thinking' && row.status === 'running') row.status = 'completed'
      }
      const callId = String(update?.toolCallId || update?.callId || '')
      const displayName = toolDisplayName(rawName)
      const args = update?.args || update?.rawInput || {}
      const detail = detailOf(rawName, args, update?.title || '')

      if (callId) {
        const existing = findRowIn(s, callId)
        if (existing) {
          if (!existing.detail && detail) {
            existing.detail = detail
            bump(s)
            paint(chatId, s)
          }
          return
        }
      }
      s.rows.push({
        kind: 'tool',
        callId,
        name: displayName,
        detail,
        status: 'running',
      })
      bump(s)
      paint(chatId, s)
    },

    onToolUpdate(chatId, update) {
      const callId = String(update?.toolCallId || update?.callId || '')
      const status = String(update?.status || '').toLowerCase()

      if (status === 'completed' || status === 'failed' || status === 'error' || status === 'cancelled' || status === 'rejected') {
        const liveRow = findRowIn(cards.get(chatId), callId)
        settleTool(chatId, callId, isToolFailed(update, liveRow?.name || ''))
        return
      }

      if (status === 'pending' || status === 'in_progress' || status === 'running' || !status) {
        const live = cards.get(chatId)
        const existing = findRowIn(live, callId)
        if (existing) {
          const rawName = String(update?.name || update?.kind || '')
          const args = update?.args || update?.rawInput || {}
          const detail = detailOf(rawName, args, update?.title || '')
          if (!existing.detail && detail) {
            existing.detail = detail
            bump(live)
            paint(chatId, live)
          }
          return
        }
        // 已在旧卡里的调用收到迟到 running 态，不重复追加
        if (callId && (doneCards.get(chatId) || []).some((e) => e.rows.some((r) => r.callId === callId))) {
          return
        }
        // 未见过的新工具直接补录
        this.onToolCall(chatId, update)
      }
    },

    // 审批卡点「拒绝」时立刻把对应工具行标红
    onToolRejected(chatId, callId) {
      return settleTool(chatId, String(callId || ''), true, { force: true })
    },

    // 运行中用户插话：用户消息已落在聊天底部，标记当前进度卡 moved，
    // 让后续新步骤在插话下方另开进度卡，避免静默改写压在上面的旧卡。
    onSteer(chatId) {
      const live = cards.get(chatId)
      if (live && (live.msgId || live.rows.length > 0)) {
        live.moved = true
      }
    },

    // 整轮正常结束：先收进度卡，再发独立绿头卡或把末段正文卡原地升绿头
    async onTurnEnd(chatId, { turn = turns.get(chatId), finalTag = '' } = {}) {
      finish(chatId, 'done')
      restoreStashedAskProse(chatId)
      const tail = takeProse(chatId)
      const alias = aliasOf?.(chatId) || 'agy'
      const displayAlias = finalTag ? `${alias} · ${finalTag}` : alias
      const bridge = resolveLark(chatId)
      const rawChatId = resolveChatId(chatId)

      if (tail) {
        finalProse.delete(chatId)
        const msgId = bridge
          ? await enqueueCreate(chatId, () => bridge.sendFinal(rawChatId, tail, displayAlias))
          : ''
        return {
          hasProse: true,
          hadTools: Boolean(turnHasTools.get(chatId)),
          finalCard: msgId ? { msgId, text: tail, alias } : null,
        }
      }

      const entry = finalProse.get(chatId)
      if (entry) {
        finalProse.delete(chatId)
        if (entry.turn === undefined || turn === undefined || entry.turn === turn) {
          const target = await entry.pending
          if (target?.msgId && typeof bridge?.finalizeCard === 'function') {
            const cardAlias = target.alias || alias
            const cardDisplayAlias = finalTag ? `${cardAlias} · ${finalTag}` : cardAlias
            await bridge.finalizeCard(target.msgId, target.text, cardDisplayAlias).catch((err) => {
              log('[progress] 原地升绿头失败', err?.message || err)
            })
            return {
              hasProse: true,
              hadTools: Boolean(turnHasTools.get(chatId)),
              finalCard: { msgId: target.msgId, text: target.text, alias: cardAlias },
            }
          }
        }
      }

      await (sendChains.get(chatId) || Promise.resolve())
      return { hasProse: false, hadTools: Boolean(turnHasTools.get(chatId)) }
    },

    // 轮被 /stop 取消：定格进度卡，保留残余正文，再按顺序发出停止卡
    async onTurnCancel(chatId, stopCard) {
      finish(chatId, 'done')
      restoreStashedAskProse(chatId)
      const tail = takeProse(chatId)
      const bridge = resolveLark(chatId)
      const rawChatId = resolveChatId(chatId)
      finalProse.delete(chatId)
      if (tail && bridge) {
        await enqueueCreate(chatId, () => bridge.sendTextCard(rawChatId, tail))
      }
      if (stopCard && bridge) {
        await enqueueCreate(chatId, () => bridge.sendCard(rawChatId, stopCard))
      } else {
        await (sendChains.get(chatId) || Promise.resolve())
      }
    },

    // 轮执行报错：进度卡定格 Failed，保住已有正文，再发错误卡
    async onTurnError(chatId, errCard) {
      finish(chatId, 'fail')
      restoreStashedAskProse(chatId)
      const tail = takeProse(chatId)
      const bridge = resolveLark(chatId)
      const rawChatId = resolveChatId(chatId)
      finalProse.delete(chatId)
      if (tail && bridge) {
        await enqueueCreate(chatId, () => bridge.sendTextCard(rawChatId, tail))
      }
      if (errCard && bridge) {
        await enqueueCreate(chatId, () => bridge.sendCard(rawChatId, errCard))
      } else {
        await (sendChains.get(chatId) || Promise.resolve())
      }
    },

    // 取出紧贴提问前攒好的正文供提问卡内嵌；若过长则立即串行先发独立正文卡，绝不乱序或丢字。
    // 同时标记当前进度卡 moved，使提问后的新工具另开新卡接在提问卡下方。
    consumeAskContext(chatId) {
      const parts = [takeStashedAskProse(chatId), takeProse(chatId)].filter(Boolean)
      const combined = parts.join('\n\n').trim()
      const live = cards.get(chatId)
      if (live && (live.msgId || live.rows.length > 0)) {
        live.moved = true
      }
      if (!combined) return ''
      if (combined.length > ASK_INLINE_PROSE_MAX) {
        flushProseBody(chatId, combined)
        return ''
      }
      return combined
    },

    // 暴露串行队列钩子（如审批卡需要排在过程消息后发出时可用）
    afterSend(chatId, fn) {
      return enqueueCreate(chatId, fn)
    },
  }
}
