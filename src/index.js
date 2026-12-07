// 主入口：单 agy 进程 + 多飞书 bot 并行接入（卡片 2.0 + 折叠进度卡 + 带遗言重启）。
// 一个 agy 进程服务所有 bot 的所有会话；每个飞书 (appId, chatId) 组合键映射独立 agy sessionId。
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from './config.js'
import { AcpClient, extractAutoReview, formatAutoReviewReason } from './acp-client.js'
import { LarkBridge } from './lark.js'
import {
  SessionStore,
  createSingleFlight,
  makeRouteKey,
  parseRouteKey,
} from './session.js'
import {
  errorCard,
  noticeCard,
  configCard,
  effortCard,
  approvalCard,
  sessionsCard,
  lockedCard,
  compactDoneCard,
  quotaCard,
  statusCard,
  parseCardAction,
} from './cards.js'
import { fetchQuota, peekQuotaCache, quotaHintForModel, formatQuotaTag } from './usage.js'
import {
  currentModelId,
  currentEffort,
  modelName,
  modelNameById,
  modelAlias,
  modelAliasById,
  effortAlias,
  effortsFor,
  topEffortFor,
  resolveTargetModel,
  resolveTargetEffort,
  parseModelOverride,
  EFFORT_LABEL,
} from './models.js'
import { classifyDanger } from './guard.js'
import { SingleInstance, reapOrphanAgyChildren } from './lock.js'
import { TranscribeMcpClient } from './transcribe.js'
import { imageBlock, inboxPath, isTextFile } from './inbound.js'
import { OutboundMcpServer, OutboundRouteMatcher } from './outbound-mcp.js'
import { createProgressTracker } from './progress.js'
import { createAskManager } from './ask.js'
import { takeContinueFile } from './continue-file.js'
import { createChatScheduler } from './turn-queue.js'

let cfg
try {
  cfg = loadConfig()
} catch (err) {
  console.error(`配置错误：${err?.message || err}`)
  process.exit(1)
}
const started = new Date()

// 审批模式固定成最宽松的一档，不在卡片上暴露。
// mode 只有 default / accept-edits / plan，accept-edits 是"改文件不问"的最高档。
const AUTO_MODE = 'accept-edits'

if (!cfg.bots.length) {
  console.error('缺少 FEISHU_APP_ID / FEISHU_APP_SECRET，检查 .env')
  process.exit(1)
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function localDateTimeStr(d = new Date()) {
  return `${localDateStr(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

mkdirSync(cfg.logDir, { recursive: true })
function log(...args) {
  const now = new Date()
  const line = `[${now.toISOString()}] ${args.join(' ')}\n`
  process.stdout.write(line)
  try {
    appendFileSync(join(cfg.logDir, `agy-bridge_${localDateStr(now)}.log`), line)
  } catch {}
}

// 单实例：systemd 已经保证一个单元只跑一个主进程，这把锁管的是"手工再跑一份"。
const instance = new SingleInstance(join(cfg.logDir, 'bridge.lock'))
const got = instance.acquire()
if (!got.ok) {
  console.error(
    `已有桥在跑：pid=${got.holder?.pid} 启动于 ${got.holder?.startedAt}。不重复启动。`,
  )
  process.exit(1)
}

// 上一轮被 SIGKILL 时 agy 子进程可能变孤儿，清掉再起，避免两份 agy 抢凭据。
reapOrphanAgyChildren(cfg.agyBin, (m) => log(m))

// 多 bot 注册表：appId -> { index, appId, name, domain, isPrimary, lark }
const bots = new Map()
for (const b of cfg.bots) {
  bots.set(b.appId, {
    ...b,
    lark: new LarkBridge({ appId: b.appId, appSecret: b.appSecret, domain: b.domain || undefined }),
  })
}
const primaryAppId = cfg.bots[0].appId

function routeInfo(routeKey) {
  const { appId, chatId } = parseRouteKey(routeKey, primaryAppId)
  const bot = bots.get(appId) || null
  return { routeKey: makeRouteKey(appId, chatId), appId, chatId, bot, lark: bot?.lark || null }
}

function larkOf(routeKey) {
  return routeInfo(routeKey).lark
}

function chatIdOf(routeKey) {
  return parseRouteKey(routeKey, primaryAppId).chatId
}

function botLabel(appId) {
  const b = bots.get(appId)
  if (b) return b.name || b.lark?.botName || (bots.size > 1 ? `bot#${b.index}` : '') || appId.slice(-6)
  return appId ? `已停用(${appId.slice(-6)})` : ''
}

function logTag(routeKey) {
  const { appId, chatId } = parseRouteKey(routeKey, primaryAppId)
  return bots.size > 1 ? `${botLabel(appId)}:${chatId}` : chatId
}

const store = new SessionStore(cfg.stateFile, { primaryAppId })
const lastSender = new Map() // routeKey -> 最近发消息真人的 open_id
const modelManualEpoch = new Map() // routeKey -> 手工切模型/强度计数，防单轮覆盖切回时盖掉用户新选型

function senderOf(routeKey) {
  return lastSender.get(routeKey) || store.get(routeKey)?.senderId || ''
}

function rememberSender(routeKey, openId) {
  if (!routeKey || !openId) return
  lastSender.set(routeKey, openId)
  if (store.get(routeKey)?.senderId !== openId) {
    store.patch(routeKey, { senderId: openId })
  }
}

function bumpModelEpoch(routeKey) {
  modelManualEpoch.set(routeKey, (modelManualEpoch.get(routeKey) || 0) + 1)
}

function resolveMcpRoute(chatId, ctx) {
  const appId = ctx?.appId || primaryAppId
  const bot = bots.get(appId)
  if (!bot) throw new Error(`未知飞书应用: ${appId}`)
  return { routeKey: makeRouteKey(appId, chatId), appId, chatId, bot, lark: bot.lark }
}

const outboundRouter = new OutboundRouteMatcher()

function activeOutboundRoutes() {
  const list = []
  for (const [rk, ts] of active) {
    if (!ts?.busy) continue
    const { appId, chatId } = parseRouteKey(rk, primaryAppId)
    if (chatId) list.push({ routeKey: rk, appId, chatId })
  }
  return list
}

const outboundMcp = new OutboundMcpServer({
  resolveRoute: ({ toolName, args }) => outboundRouter.resolveAsync({
    toolName,
    args,
    getActiveRoutes: activeOutboundRoutes,
  }),
  sendFile: (chatId, filePath, opts, ctx) => {
    const r = resolveMcpRoute(chatId, ctx)
    return r.lark.sendFile(r.chatId, filePath, opts)
  },
  renameSession: (chatId, title, ctx) => {
    const r = resolveMcpRoute(chatId, ctx)
    const clean = String(title || '').trim().slice(0, 60)
    if (!clean) throw new Error('标题不能为空')
    const rec = store.get(r.routeKey)
    if (rec?.sessionId) store.setTitle(rec.sessionId, clean)
    store.patch(r.routeKey, { title: clean })
    return `会话标题已改为「${clean}」`
  },
  buzzUser: async (chatId, text, ctx) => {
    const r = resolveMcpRoute(chatId, ctx)
    const openId = senderOf(r.routeKey)
    if (!openId) throw new Error('尚未记录用户 open_id，请先发一条消息')
    const res = await r.lark.buzz(r.chatId, openId, text)
    if (!res.ok) throw new Error(res.reason || '加急失败')
    return `已加急提醒：${text}`
  },
  log,
})

const baseMcpServers = cfg.enableMcp ? [...(cfg.extraMcpServers || [])] : []

function mcpServersFor(routeKey) {
  const list = [...baseMcpServers]
  const { chatId } = parseRouteKey(routeKey, primaryAppId)
  // 全局共用同一个 feishu MCP URL，路由由 outboundRouter 按 ACP sessionId 精确归属，
  // 防止 agy acp 合并多会话同名不同 URL 产生 feishu_xxxxxxxx 重复工具导致发串 bot。
  if (outboundMcp.port && chatId) list.push(outboundMcp.mcpServer())
  return list
}

// ---------- ACP 客户端 ----------
let shuttingDown = false
const acp = new AcpClient({ bin: cfg.agyBin })
acp.on('stderr', (d) => log('[agy]', d.trim().slice(0, 300)))
acp.on('error', (e) => log('[agy error]', e.message))
acp.on('exit', (info) => {
  log('[agy] 进程退出', JSON.stringify(info))
  askManager.cancelAllRoutes('agy 进程已断开')
  if (shuttingDown) return
  initDone = false
  sidToRoute.clear()
  // 留短窗让在途 runTurn 发出错误卡并刷盘，随后非零退出交由 systemd 拉起新进程完整恢复会话
  setTimeout(() => {
    store.flush()
    process.exit(1)
  }, 1500)
})

// 每个 chat 的活动轮次状态（进度卡与正文缓冲交由 progress 管理）
const active = new Map()

function turnState(chatId) {
  let st = active.get(chatId)
  if (!st) {
    st = { busy: false, t0: 0, pending: new Map(), steer: null, promptGen: 0 }
    active.set(chatId, st)
  }
  return st
}

// 进度折叠卡 + 正文分流状态机（按 routeKey 路由到对应 bot）
const progress = createProgressTracker({
  larkOf,
  chatIdOf,
  aliasOf: (routeKey) => {
    const rec = store.get(routeKey)
    const st = rec?.sessionId ? acp.session(rec.sessionId) : null
    return modelAlias(st)
  },
  effortOf: (routeKey) => {
    const rec = store.get(routeKey)
    const st = rec?.sessionId ? acp.session(rec.sessionId) : null
    return effortAlias(st)
  },
  contextPctOf: (routeKey) => {
    const rec = store.get(routeKey)
    const st = rec?.sessionId ? acp.session(rec.sessionId) : null
    const cu = st?.contextUsage
    if (!cu || !cu.size) return null
    return Math.max(0, Math.min(100, Math.round((cu.used / cu.size) * 100)))
  },
  debounceMs: cfg.progressDebounceMs,
  log,
})

// 交互提问（ACP elicitation/create → 飞书 2.0 提问卡，支持按钮、多选勾选、表单输入与直接打字）
const askManager = createAskManager({
  sendCard: (routeKey, card) => {
    const { chatId, lark: bridge } = routeInfo(routeKey)
    if (!bridge) throw new Error('未知飞书应用')
    return progress.afterSend(routeKey, () => bridge.sendCard(chatId, card))
  },
  editCard: (routeKey, messageId, card) => {
    const bridge = larkOf(routeKey)
    if (!bridge || !messageId) return
    return bridge.editCard(messageId, card)
  },
  buzz: (routeKey, openId, text) => {
    const { chatId, lark: bridge } = routeInfo(routeKey)
    if (!bridge) return
    return bridge.buzz(chatId, openId, text).then((r) => {
      if (!r.ok) log('[buzz] 提问提醒未生效', r.reason)
    })
  },
  senderOf,
  waitBuzzMs: cfg.waitBuzzMs,
  timeoutMs: cfg.askTimeoutMs,
  log: (tag, rk, ...rest) => log(tag, rk ? logTag(rk) : '', ...rest),
})

acp.on('update', ({ sessionId, update }) => {
  const routeKey = routeOf(sessionId)
  if (!routeKey) return
  const kind = update.sessionUpdate
  if (kind === 'agent_thought_chunk') {
    progress.onThoughtChunk(routeKey)
  } else if (kind === 'agent_message_chunk') {
    progress.onMessageChunk(routeKey, update.content?.text)
  } else if (kind === 'tool_call') {
    const { appId, chatId } = parseRouteKey(routeKey, primaryAppId)
    outboundRouter.recordToolCall({
      routeKey,
      appId,
      chatId,
      toolCallId: update?.toolCallId || update?.callId || '',
      rawName: update?.name || update?.kind || '',
      args: update?.args || update?.rawInput || {},
    })
    progress.onToolCall(routeKey, update)
  } else if (kind === 'tool_call_update') {
    const { appId, chatId } = parseRouteKey(routeKey, primaryAppId)
    outboundRouter.recordToolCall({
      routeKey,
      appId,
      chatId,
      toolCallId: update?.toolCallId || update?.callId || '',
      rawName: update?.name || update?.kind || '',
      args: update?.args || update?.rawInput || {},
      status: update?.status || '',
    })
    progress.onToolUpdate(routeKey, update)
  }
})

// 审批：先用 guard 判定，危险才出卡；不危险的直接放行
acp.on('clientRequest', (msg) => {
  handleClientRequest(msg).catch((err) => log('[clientRequest] 处理失败', err?.message || err))
})

function clearPendingTimers(item) {
  if (!item) return
  if (item.timeoutTimer) {
    clearTimeout(item.timeoutTimer)
    item.timeoutTimer = null
  }
  if (item.buzzTimer) {
    clearTimeout(item.buzzTimer)
    item.buzzTimer = null
  }
}

async function rejectAllPending(routeKey, reasonTitle = '已取消') {
  const askCancelled = askManager.cancelAll(routeKey, reasonTitle)
  const st = active.get(routeKey)
  if (!st?.pending?.size) return askCancelled
  const bridge = larkOf(routeKey)
  const items = [...st.pending.values()]
  st.pending.clear()
  for (const item of items) {
    clearPendingTimers(item)
    if (item.toolCallId) progress.onToolRejected(routeKey, item.toolCallId)
    acp.respond(item.msg.id, { outcome: { outcome: 'selected', optionId: 'reject' } })
    if (item.cardMsgId && bridge) {
      void bridge.editCard(item.cardMsgId, lockedCard({
        title: reasonTitle,
        body: `\`${item.name || '工具'}\` 已拒绝。`,
        template: 'grey',
      })).catch(() => {})
    }
  }
  return items.length + askCancelled
}

async function handleClientRequest(msg) {
  const sid = msg.params?.sessionId
  const routeKey = routeOf(sid)
  if (!routeKey) {
    acp.respondError(msg.id, -32000, '未知会话')
    return
  }
  const { chatId, lark: bridge } = routeInfo(routeKey)

  if (msg.method === 'session/request_permission') {
    const toolCall = msg.params?.toolCall || {}
    const name = toolCall.name || ''
    const args = toolCall.args || toolCall.rawInput || {}
    const command = args.CommandLine || args.command || toolCall.title || ''
    const toolCallId = String(toolCall.toolCallId || toolCall.callId || '')

    const { appId } = parseRouteKey(routeKey, primaryAppId)
    outboundRouter.recordToolCall({
      routeKey,
      appId,
      chatId,
      toolCallId,
      rawName: name,
      args,
    })

    // MCP 工具：带 mcp_ 前缀（桥内嵌 feishu 工具及用户显式配置的 MCP）直接放行
    const isMcp = String(name).startsWith('mcp_')
    const danger = isMcp ? null : classifyDanger(name, args)
    const autoReview = extractAutoReview(msg.params)
    if (autoReview) {
      let raw = ''
      try { raw = JSON.stringify(autoReview).slice(0, 400) } catch { raw = String(autoReview) }
      log('[autoReview]', logTag(routeKey), name || toolCall.title || '-', danger ? 'card' : 'allow', raw)
    }

    if (!danger) {
      acp.respond(msg.id, { outcome: { outcome: 'selected', optionId: 'allow' } })
      return
    }
    if (!bridge) {
      acp.respond(msg.id, { outcome: { outcome: 'selected', optionId: 'reject' } })
      return
    }

    const reqId = String(msg.id)
    const st = turnState(routeKey)
    const entry = { msg, name, command, args, toolCallId, cardMsgId: '', timeoutTimer: null, buzzTimer: null }
    st.pending.set(reqId, entry)

    const card = approvalCard({
      title: '高危操作待确认',
      command: command || JSON.stringify(args).slice(0, 1500),
      cwd: acp.session(sid)?.cwd,
      requestId: reqId,
      toolName: name || toolCall.title,
      reason: String(danger),
      autoReviewReason: formatAutoReviewReason(autoReview),
    })
    const mid = await progress.afterSend(routeKey, () => bridge.sendCard(chatId, card))
    entry.cardMsgId = mid || ''

    // 等待超阈值发加急提醒（如已开通权限）
    if (cfg.waitBuzzMs > 0) {
      entry.buzzTimer = setTimeout(() => {
        if (!st.pending.has(reqId)) return
        const openId = senderOf(routeKey)
        if (!openId) return
        void bridge.buzz(chatId, openId, `高危操作等待确认：${name || '命令'}`).then((r) => {
          if (!r.ok) log('[buzz] 审批提醒未生效', r.reason)
        }).catch(() => {})
      }, cfg.waitBuzzMs)
      entry.buzzTimer.unref?.()
    }

    // 超时未点自动拒绝并收起审批卡
    if (cfg.approvalTimeoutMs > 0) {
      entry.timeoutTimer = setTimeout(() => {
        const cur = st.pending.get(reqId)
        if (!cur) return
        st.pending.delete(reqId)
        clearPendingTimers(cur)
        if (cur.toolCallId) progress.onToolRejected(routeKey, cur.toolCallId)
        acp.respond(cur.msg.id, { outcome: { outcome: 'selected', optionId: 'reject' } })
        log('[approval] 超时自动拒绝', logTag(routeKey), reqId, cur.name)
        if (cur.cardMsgId) {
          void bridge.editCard(cur.cardMsgId, lockedCard({
            title: '审批已超时',
            body: `\`${cur.name || '工具'}\` 超时未确认，已按默认拒绝。`,
            template: 'grey',
          })).catch(() => {})
        }
      }, cfg.approvalTimeoutMs)
      entry.timeoutTimer.unref?.()
    }

    log('[approval] 出卡', logTag(routeKey), mid, name, danger)
    return
  }

  if (msg.method === 'elicitation/create') {
    if (msg.params?.mode !== 'form') {
      acp.respondError(msg.id, -32602, `不支持的 elicitation 模式: ${msg.params?.mode || '未指定'}`)
      return
    }
    if (!bridge) {
      acp.respond(msg.id, { action: 'cancel' })
      return
    }
    try {
      const context = progress.consumeAskContext(routeKey)
      const result = await askManager.handleElicitation(routeKey, msg.params, { context })
      acp.respond(msg.id, result)
    } catch (err) {
      log('[ask] 提问处理失败', logTag(routeKey), err?.message || err)
      acp.respond(msg.id, { action: 'cancel' })
    }
    return
  }

  if (msg.method === 'fs/read_text_file' || msg.method === 'fs/write_text_file') {
    // P0-P3 声明不支持 fs，agy 用自己的内置工具，不该走到这里
    acp.respondError(msg.id, -32601, '不支持 fs 代理')
    return
  }

  acp.respondError(msg.id, -32601, `未实现: ${msg.method}`)
}

// sessionId → routeKey 反查
const sidToRoute = new Map()
function routeOf(sessionId) {
  return sidToRoute.get(sessionId) || null
}

// ---------- 会话管理 ----------
const agyBootFlight = createSingleFlight()
const sessionFlight = createSingleFlight()
let initDone = false
async function ensureAgy() {
  if (initDone) return
  return agyBootFlight.run('agy', async () => {
    if (initDone) return
    acp.start()
    const init = await acp.initialize()
    log('[agy] initialize ok', init.agentInfo?.name, init.agentInfo?.version, JSON.stringify(acp.capabilities()))
    initDone = true
  })
}

// ---------- 并发上限 ----------
// 3.5G 内存的机器，实测单会话约 180MB、3 并发 267MB。上限设 3，超出的排队而不是拒绝。
// 排队只排"同一时刻太多人在问"，不排队的话会话数一多就把内存吃穿。
const MAX_CONCURRENT = Math.max(1, cfg.maxSessions || 3)
let running = 0
const waitQueue = []

async function withSlot(fn) {
  if (running >= MAX_CONCURRENT) {
    await new Promise((resolve) => waitQueue.push(resolve))
  }
  running += 1
  try {
    return await fn()
  } finally {
    running -= 1
    const next = waitQueue.shift()
    if (next) next()
  }
}

// ---------- 会话空闲回收 ----------
// 会话在 agy 里挂着会一直占内存。空闲超过阈值就 session/close 释放，
// 但会话映射（sessionId）留在 store 里，下次来消息靠 session/load 接回历史。
const IDLE_MS = Math.max(60_000, Number(cfg.idleMs || 30 * 60 * 1000))
const lastUsed = new Map()

function touch(chatId) {
  lastUsed.set(chatId, Date.now())
}

function isRouteBusy(routeKey) {
  const st = active.get(routeKey)
  return Boolean(st?.busy || st?.pending?.size || askManager.hasPending(routeKey) || scheduler.isBusy(routeKey))
}

async function reapIdleSessions() {
  const now = Date.now()
  for (const [sessionId, routeKey] of [...sidToRoute.entries()]) {
    if (sessionFlight.has(routeKey)) continue
    if (isRouteBusy(routeKey)) continue
    const used = lastUsed.get(routeKey) || 0
    if (now - used < IDLE_MS) continue
    try {
      await acp.closeSession(sessionId)
      sidToRoute.delete(sessionId)
      log('[reap] 空闲回收', logTag(routeKey), sessionId.slice(0, 8))
    } catch (err) {
      log('[reap] 回收失败', logTag(routeKey), err.message)
    }
  }
}

let reapTimer = null
function startIdleReaper() {
  if (reapTimer) return
  reapTimer = setInterval(() => {
    reapIdleSessions().catch((e) => log('[reap] 出错', e.message))
  }, Math.min(IDLE_MS, 5 * 60 * 1000))
  reapTimer.unref?.()
}

function saveSessionPrefs(routeKey, session) {
  if (!session) return
  const cur = store.get(routeKey)
  if (cur?.sessionId && cur.sessionId !== session.sessionId) return
  const eff = currentEffort(session) || null
  store.patch(routeKey, {
    model: currentModelId(session) || null,
    effort: eff,
    ...(eff ? { lastEffort: eff } : {}),
  })
}

// 查询某个 sessionId 是否被除 selfRouteKey 外的其他活跃 bot 窗口占用
function activeHolderOf(sessionId, selfRouteKey = '') {
  const sid = String(sessionId || '')
  if (!sid) return null
  const liveKey = sidToRoute.get(sid)
  if (liveKey && liveKey !== selfRouteKey) {
    const { appId } = parseRouteKey(liveKey, primaryAppId)
    if (bots.has(appId)) {
      return { routeKey: liveKey, appId, botName: botLabel(appId) || '其他窗口', busy: isRouteBusy(liveKey) }
    }
  }
  for (const rec of store.findBySessionId(sid, primaryAppId)) {
    if (rec.key === selfRouteKey) continue
    if (!bots.has(rec.appId)) continue
    return { routeKey: rec.key, appId: rec.appId, botName: botLabel(rec.appId) || '其他窗口', busy: isRouteBusy(rec.key) }
  }
  return null
}

function buildSessionMeta(selfRouteKey) {
  const owners = {}
  for (const rec of store.list(primaryAppId)) {
    if (!rec.sessionId || rec.key === selfRouteKey || !bots.has(rec.appId)) continue
    owners[rec.sessionId] = { botName: botLabel(rec.appId) || '其他窗口', busy: isRouteBusy(rec.key) }
  }
  for (const [sid, rk] of sidToRoute.entries()) {
    if (rk === selfRouteKey || owners[sid]) continue
    const { appId } = parseRouteKey(rk, primaryAppId)
    if (!bots.has(appId)) continue
    owners[sid] = { botName: botLabel(appId) || '其他窗口', busy: isRouteBusy(rk) }
  }
  const origins = {}
  if (bots.size > 1) {
    for (const [sid, appId] of Object.entries(store.originsSnapshot())) {
      const label = botLabel(appId)
      if (label) origins[sid] = label
    }
  }
  const titles = store.titlesSnapshot()
  return { owners, origins, titles }
}

// 单飞加载：同一 routeKey 并发调用共享同一次 loadSession/newSession，彻底杜绝预热与入站互杀
async function getSession(routeKey, { prefs = null } = {}) {
  return sessionFlight.run(routeKey, async () => {
    await ensureAgy()
    const rec = store.get(routeKey)
    if (rec?.sessionId) {
      const holder = sidToRoute.get(rec.sessionId)
      const existing = acp.session(rec.sessionId)
      if (existing && (!holder || holder === routeKey)) {
        sidToRoute.set(rec.sessionId, routeKey)
        return existing
      }
      if (holder && holder !== routeKey) {
        log('[session] 会话正被其他窗口持有，开新会话', logTag(routeKey), rec.sessionId.slice(0, 8), 'holder=' + logTag(holder))
      } else {
        // 桥重启过或空闲回收：session/load 恢复历史并沿用落盘的模型与 effort
        try {
          const st = await acp.loadSession(rec.sessionId, { cwd: cfg.agyCwd, mcpServers: mcpServersFor(routeKey) })
          sidToRoute.set(rec.sessionId, routeKey)
          await acp.waitForCommands(rec.sessionId, { timeout: 3000 })
          const savedEffort = rec.effort || rec.lastEffort || null
          const savedPrefs = (rec.model || savedEffort)
            ? { model: rec.model || null, effort: savedEffort }
            : null
          await applySessionDefaults(rec.sessionId, savedPrefs)
          const fresh = acp.session(rec.sessionId) || st
          saveSessionPrefs(routeKey, fresh)
          log('[session] 恢复成功', logTag(routeKey), rec.sessionId.slice(0, 8), currentModelId(fresh) || '-', currentEffort(fresh) || '不分档')
          return fresh
        } catch (err) {
          log('[session] 恢复失败，开新会话', logTag(routeKey), err.message)
        }
      }
    }
    const st = await acp.newSession({ cwd: cfg.agyCwd, mcpServers: mcpServersFor(routeKey) })
    await acp.waitForCommands(st.sessionId, { timeout: 3000 })
    const fallbackEffort = rec?.effort || rec?.lastEffort || null
    const effectivePrefs = prefs || ((rec?.model || fallbackEffort)
      ? { model: rec?.model || null, effort: fallbackEffort }
      : null)
    await applySessionDefaults(st.sessionId, effectivePrefs)
    const fresh = acp.session(st.sessionId) || st
    const curEffort = currentEffort(fresh) || null
    const lastEffort = curEffort || effectivePrefs?.effort || null
    sidToRoute.set(fresh.sessionId, routeKey)
    store.set(routeKey, {
      sessionId: fresh.sessionId,
      title: '',
      model: currentModelId(fresh) || null,
      effort: curEffort,
      ...(lastEffort ? { lastEffort } : {}),
      ...(senderOf(routeKey) ? { senderId: senderOf(routeKey) } : {}),
    })
    log('[session] 新建', logTag(routeKey), fresh.sessionId.slice(0, 8), currentModelId(fresh) || '-', currentEffort(fresh) || '不分档')
    return fresh
  })
}

function modelView(session) {
  const pick = (id) => session?.configOptions?.find((c) => c.id === id)?.currentValue
  const eff = currentEffort(session)
  return {
    model: modelName(session),
    effort: eff ? (EFFORT_LABEL[eff] || eff) : null,
    mode: pick('mode'),
  }
}

function formatEffortText(session, view, effort, prevEffort = null) {
  if (!effort) return '强度：不分档'
  const label = view.effort || EFFORT_LABEL[effort] || effort
  const supported = effortsFor(session, currentModelId(session))
  if (prevEffort && prevEffort !== effort && !supported.includes(prevEffort)) {
    return `强度：**${label}**（原 ${EFFORT_LABEL[prevEffort] || prevEffort} 不支持，已切最相近）`
  }
  return `强度：**${label}**`
}

// 开会话/恢复会话时把审批模式拉到最松，按偏好尽量继承模型和强度（不支持时切最相近档位）。
// 各模型档位不同（Carbon / Claude 到 high，Orchestrator 不分档），所以每次都要按最终模型重算。
async function applySessionDefaults(sessionId, prefs = null) {
  let st = acp.session(sessionId)
  if (!st) return

  const mode = st.configOptions?.find((c) => c.id === 'mode')
  if (mode && mode.currentValue !== AUTO_MODE && (mode.options || []).some((o) => o.value === AUTO_MODE)) {
    try {
      await acp.setConfig(sessionId, 'mode', AUTO_MODE)
      log('[config] 默认模式 →', AUTO_MODE)
    } catch (err) {
      log('[config] 默认模式失败', err.message)
    }
  }

  if (prefs?.model) {
    const plan = resolveTargetModel(st, prefs.model)
    if (plan.needSet && plan.targetModel) {
      try {
        await acp.setConfig(sessionId, 'model', plan.targetModel)
        log('[config] 继承模型 →', plan.targetModel)
      } catch (err) {
        log('[config] 继承模型失败，保留默认', plan.targetModel, err.message)
      }
    }
    st = acp.session(sessionId) || st
  }

  const targetModel = currentModelId(st)
  const want = resolveTargetEffort(st, targetModel, prefs?.effort)
  const cur = st.configOptions?.find((c) => c.id === 'thought_level')?.currentValue
  if (want && cur !== want) {
    try {
      await acp.setConfig(sessionId, 'thought_level', want)
      const reason = !prefs?.effort
        ? '默认强度 →'
        : want === prefs.effort
          ? '继承强度 →'
          : `相近强度(${prefs.effort}→${want}) →`
      log('[config]', reason, want)
    } catch (err) {
      log('[config] 设置强度失败', want, err.message)
    }
  }
}

// ---------- 双额度池低额/限流提示 ----------
const QUOTA_BG_INTERVAL_MS = 10 * 60_000
const QUOTA_WARN_COOLDOWN_MS = 30 * 60_000
let lastBgQuotaAt = 0
const lastQuotaWarnAt = new Map() // `${chatId}:${groupKey}` -> ts

async function quotaHintOnError(modelId) {
  try {
    const quota = await fetchQuota({ bin: cfg.agyBin, timeoutMs: 8000 })
    return quotaHintForModel(quota, modelId)?.summary || ''
  } catch {
    return ''
  }
}

function warnLowQuotaFromSnapshot(routeKey, modelId, quota) {
  if (!routeKey || !modelId || !quota) return
  const { chatId, lark: bridge } = routeInfo(routeKey)
  if (!bridge) return
  const hint = quotaHintForModel(quota, modelId)
  if (!hint?.low || !hint.summary) return
  const key = `${routeKey}:${hint.groupKey}`
  const prev = lastQuotaWarnAt.get(key) || 0
  if (Date.now() - prev < QUOTA_WARN_COOLDOWN_MS) return
  lastQuotaWarnAt.set(key, Date.now())
  void bridge.sendCard(chatId, noticeCard({
    title: '配额偏低提醒',
    template: 'orange',
    body: hint.summary,
  })).catch(() => {})
}

// 绿头卡零延迟发出后，后台异步拉一次最新配额：仅在数字变化或初始无缓存时原地改绿头标题，并顺手做低额提醒。
function refreshQuotaAfterTurn(routeKey, modelId, { finalCard = null, initialTag = '', checkLowQuota = false } = {}) {
  if (!finalCard?.msgId && !checkLowQuota) return
  const bridge = larkOf(routeKey)
  void fetchQuota({ bin: cfg.agyBin, timeoutMs: 12_000, fresh: true })
    .then((quota) => {
      if (!quota) return
      lastBgQuotaAt = Date.now()
      if (finalCard?.msgId && bridge) {
        const freshTag = formatQuotaTag(quota, modelId)
        if (freshTag && freshTag !== initialTag) {
          const nextAlias = `${finalCard.alias} · ${freshTag}`
          void bridge.finalizeCard(finalCard.msgId, finalCard.text, nextAlias).catch((err) => {
            log('[quota] 回填绿头额度失败', logTag(routeKey), err?.message || err)
          })
        }
      }
      if (checkLowQuota) warnLowQuotaFromSnapshot(routeKey, modelId, quota)
    })
    .catch(() => {})
}

function maybeWarnLowQuota(routeKey, modelId) {
  if (!routeKey || !modelId) return
  const now = Date.now()
  const cached = peekQuotaCache()
  const needFetch = !cached || (now - lastBgQuotaAt >= QUOTA_BG_INTERVAL_MS)
  if (needFetch) lastBgQuotaAt = now
  const job = needFetch
    ? fetchQuota({ bin: cfg.agyBin, timeoutMs: 10_000 })
    : Promise.resolve(cached.value)
  void job.then((quota) => warnLowQuotaFromSnapshot(routeKey, modelId, quota)).catch(() => {})
}

function buildPromptBlocks(text, extraBlocks = []) {
  const blocks = []
  if (text) blocks.push({ type: 'text', text })
  if (extraBlocks.length) blocks.push(...extraBlocks)
  return blocks
}

// 透传给 agy 的斜杠命令（如 /compact /plan /bye /goal）走独立轮次，不并入当前轮插话；
// 以绝对路径开头的普通文本（如 /home/user/a.txt）含后续斜杠，不误判。
function isSlashCommandText(text) {
  return /^\/[a-z][a-z0-9_-]*(?:\s|$)/i.test(String(text || '').trim())
}

function canSteerRoute(routeKey, item) {
  if (item?.override || item?.standalone) return false
  const ts = active.get(routeKey)
  if (!ts?.steer) return false
  if (ts.pending?.size > 0 || askManager.hasPending(routeKey)) return false
  return true
}

function steerRoute(routeKey, batch) {
  const ts = active.get(routeKey)
  if (!ts?.steer) return false
  if (ts.pending?.size > 0 || askManager.hasPending(routeKey)) return false
  const blocks = buildPromptBlocks(batch?.text, batch?.blocks)
  if (!blocks.length) return false
  return ts.steer(blocks)
}

// 每会话调度器（按 routeKey 隔离）：连发附件短窗聚合 + 运行中优先插话（不可插话时排队）+ /stop 清空
const scheduler = createChatScheduler({
  burstWaitMs: cfg.burstWaitMs,
  onDispatch: (routeKey, batch) => runTurn(routeKey, batch),
  canSteer: canSteerRoute,
  onSteer: steerRoute,
  onQueued: (routeKey, size, item) => {
    if (size !== 1) return
    const { chatId, lark: bridge } = routeInfo(routeKey)
    if (!bridge) return
    const tag = item?.override ? `（将临时切 ${item.override.alias} 执行）` : ''
    void bridge.sendText(chatId, `已加入排队，当前轮结束后自动接着处理${tag}（/stop 可一并取消）`).catch(() => {})
  },
})

// ---------- 消息处理 ----------
async function onMessage(appId, msg) {
  const { chatId, text, messageId, chatType, messageType, senderId, parentId } = msg
  const routeKey = makeRouteKey(appId, chatId)
  const bridge = bots.get(appId)?.lark
  if (!bridge) return
  // 收到就记一笔，排查"发消息没反应"时先看这行有没有
  log('[inbound]', `chat=${logTag(routeKey)}`, `type=${chatType}`, `kind=${messageType}`, `msg=${messageId}`, `len=${String(text || '').length}`)

  // 群里只在 @ 了本 bot 时响应
  if (chatType !== 'p2p') {
    const mentioned = (msg.mentions || []).some((m) => m.id?.open_id && m.id.open_id === bridge.botOpenId)
    if (!mentioned) return
  }

  if (senderId) rememberSender(routeKey, senderId)

  let body = text.trim()
  // 去掉 @ 前缀
  if (chatType !== 'p2p') {
    body = body.replace(/@_user_\d+/g, '').trim()
  }

  const hasRawAttachment = (messageType !== 'text' && messageType !== 'post')
    || Boolean(msg.extraImages?.length)
    || Boolean(msg.extraFiles?.length)
  const ackEmoji = body.toLowerCase() === '/stop' ? 'OK' : 'THUMBSUP'
  let reacted = false
  const reactOnce = (emoji = ackEmoji) => {
    if (reacted) return
    reacted = true
    void bridge.react(messageId, emoji)
  }

  // 单轮临时模型："/opus 任务内容"（支持纯文本或带附件，跑完自动切回原模型）
  const override = parseModelOverride(body)
  if (override) {
    reactOnce()
    if (!override.body && !hasRawAttachment) {
      await bridge.sendText(
        chatId,
        `用法：/${override.alias} <任务内容>（只在本轮临时使用 ${modelNameById(override.modelId)} 最高档，跑完自动切回原模型）`,
      )
      return
    }
    body = override.body
  } else {
    // 桥内置斜杠命令只认不带附件的文本消息
    const pureText = (messageType === 'text' || messageType === 'post') && !hasRawAttachment
    if (pureText && body.startsWith('/')) {
      reactOnce()
      const ok = await handleCommand(routeKey, body)
      if (ok) return
    }
    // 当前窗口有待答提问卡时，直接打字即提交自定义回答（不进排队）
    if (pureText && body && askManager.hasPending(routeKey)) {
      if (askManager.answerText(routeKey, body)) {
        reactOnce('OK')
        return
      }
    }
  }

  // 收集随消息带来的附件，转成 agy 能吃的块
  let attach
  try {
    attach = await collectAttachments(routeKey, msg)
  } catch (err) {
    log('[inbound] 附件处理失败', logTag(routeKey), err.message)
    await bridge.sendCard(chatId, errorCard({ title: '附件没接住', body: friendlyError(err) }))
    return
  }

  // 若用户在飞书里引用回复了历史消息，捞取原消息摘要拼在正文前
  if (parentId) {
    const quoted = await bridge.getMessageText(parentId)
    if (quoted) {
      const prefix = `[引用消息]\n> ${quoted.replace(/\n/g, '\n> ')}`
      body = body ? `${prefix}\n\n${body}` : prefix
    }
  }

  if (!body && !attach?.blocks?.length) {
    // 纯附件且没转出任何内容，说明这条消息类型还不支持
    if (messageType && messageType !== 'text') {
      await bridge.sendText(chatId, `这条 ${messageType} 消息暂时处理不了`)
    }
    return
  }

  reactOnce()
  scheduler.enqueue(routeKey, {
    text: body,
    blocks: attach?.blocks || [],
    override: override ? { alias: override.alias, modelId: override.modelId } : null,
    standalone: !override && !hasRawAttachment && isSlashCommandText(body),
    hasAttachment: hasRawAttachment,
    isUserTurn: true,
  })
}

// 把图片/文件/语音变成 prompt 内容块。语音走可选转写 MCP，因为 agy 暂不支持 audio 块。
async function collectAttachments(routeKey, msg) {
  const { messageId, messageType, content = {}, extraImages = [], extraFiles = [] } = msg
  const bridge = larkOf(routeKey)
  const blocks = []
  const notes = []

  const grab = async (fileKey, type, name, fallbackExt) => {
    const dest = inboxPath(cfg.inboxDir, messageId, name, fallbackExt, routeKey)
    await bridge.downloadResource(messageId, fileKey, type, dest)
    return dest
  }

  const handleFile = async (fileKey, rawName) => {
    const name = rawName || 'file'
    const dest = await grab(fileKey, 'file', name)
    if (isTextFile(name)) {
      const buf = readFileSync(dest)
      // 文本文件直接内联，省得 agy 再读一次盘
      if (buf.length <= 512 * 1024) {
        blocks.push({ type: 'text', text: `[文件 ${name}]\n\`\`\`\n${buf.toString('utf8')}\n\`\`\`` })
      } else {
        notes.push(`用户发来文件：${dest}（${name}，超过 512KB 未内联）`)
      }
    } else {
      notes.push(`用户发来文件：${dest}（${name}）`)
    }
  }

  if (messageType === 'image' && content.image_key) {
    const dest = await grab(content.image_key, 'image', 'image', '.png')
    const buf = readFileSync(dest)
    blocks.push(imageBlock(buf))
  }

  // 富文本里的图片与附带文件一并带上
  for (const key of extraImages) {
    if (!key) continue
    const dest = await grab(key, 'image', 'image', '.png')
    blocks.push(imageBlock(readFileSync(dest)))
  }

  for (const f of extraFiles) {
    if (!f?.fileKey) continue
    await handleFile(f.fileKey, f.name)
  }

  if (messageType === 'file' && content.file_key) {
    await handleFile(content.file_key, content.file_name)
  }

  if (messageType === 'audio' && content.file_key) {
    const dest = await grab(content.file_key, 'file', 'voice', '.opus')
    const text = await transcribe(dest)
    if (text) {
      blocks.unshift({ type: 'text', text: `[语音转写]\n${text}` })
    } else {
      notes.push(`用户发来语音，转写为空，文件在 ${dest}`)
    }
  }

  if (messageType === 'media' && content.file_key) {
    const dest = await grab(content.file_key, 'file', content.file_name || 'media', '.mp4')
    notes.push(`用户发来视频：${dest}（${content.duration || 0}ms）`)
  }

  if (notes.length) blocks.push({ type: 'text', text: notes.join('\n') })
  if (!blocks.length) return null
  return { blocks }
}

async function transcribe(path) {
  if (!cfg.transcribeMcpUrl) return ''
  try {
    const c = new TranscribeMcpClient({
      url: cfg.transcribeMcpUrl,
      token: cfg.transcribeMcpToken,
      toolName: cfg.transcribeMcpTool,
    })
    return await c.transcribe(path)
  } catch (err) {
    log('[inbound] 语音转写失败', err.message)
    return ''
  }
}

async function runTurn(routeKey, batch) {
  const { chatId, lark: bridge } = routeInfo(routeKey)
  if (!bridge) return
  const { text = '', blocks: extraBlocks = [], override = null, isUserTurn = true } = typeof batch === 'string'
    ? { text: batch }
    : (batch || {})

  let st
  try {
    st = await getSession(routeKey)
  } catch (err) {
    log('[turn] 建会话失败', logTag(routeKey), err.message)
    await bridge.sendCard(chatId, errorCard({ title: '会话建立失败', body: friendlyError(err) }))
    return
  }

  const ts = turnState(routeKey)
  ts.t0 = Date.now()
  ts.busy = true
  touch(routeKey)

  // 并发槽排队：超过全机并发上限时先给轻提示，拿到执行槽再由 ProgressTracker 建正式进度折叠卡
  if (running >= MAX_CONCURRENT) {
    await bridge.sendCard(chatId, lockedCard({
      title: '已排队',
      body: '前面还有任务在跑，轮到你立刻开始。',
      template: 'grey',
    })).catch(() => {})
  }

  let activeModelId = currentModelId(st)
  try {
    await withSlot(async () => {
      const sid = st.sessionId
      let restoreInfo = null

      try {
        if (override?.modelId) {
          const freshBefore = acp.session(sid) || st
          const prevModel = currentModelId(freshBefore)
          const prevEffort = currentEffort(freshBefore)
          const startEpoch = modelManualEpoch.get(routeKey) || 0
          restoreInfo = { sid, prevModel, prevEffort, startEpoch }
          try {
            if (override.modelId !== prevModel) {
              await acp.setConfig(sid, 'model', override.modelId)
            }
            const afterModel = acp.session(sid) || freshBefore
            const wantTop = topEffortFor(afterModel, override.modelId)
            if (wantTop && currentEffort(afterModel) !== wantTop) {
              await acp.setConfig(sid, 'thought_level', wantTop)
            }
            activeModelId = currentModelId(acp.session(sid)) || override.modelId
            log('[override] 单轮临时切换 →', logTag(routeKey), override.modelId, wantTop || '不分档')
          } catch (err) {
            log('[override] 临时切模型失败，中止本轮', logTag(routeKey), override.modelId, err.message)
            throw new Error(`临时切换到 ${modelNameById(override.modelId)} 失败：${err.message}`)
          }
        }

        const isCompact = /^\/compact(?:\s|$)/i.test(String(text || '').trim())
        const beforeUsage = isCompact && acp.session(sid)?.contextUsage
          ? { ...acp.session(sid).contextUsage }
          : null
        const turn = progress.onTurnStart(
          routeKey,
          isCompact ? { label: 'compacting', detail: '压缩上下文' } : undefined,
        )
        // 文本 + 附件块拼成一次 prompt；纯附件时正文为空，只发块
        const blocks = buildPromptBlocks(text, extraBlocks)
        let currentGen = ++ts.promptGen
        let currentPromise = acp.prompt(sid, blocks, { timeout: 0 })
        let steerCount = 0

        if (!isCompact) {
          ts.steer = (steerBlocks) => {
            const prev = currentPromise
            // 被新插话接管的旧 prompt 绝不产生未捕获异常
            void prev.catch((err) => log('[steer] 被接管的旧 prompt 异常', logTag(routeKey), err?.message || err))
            currentGen = ++ts.promptGen
            steerCount += 1
            progress.onSteer(routeKey)
            touch(routeKey)
            log('[steer] 跑中插话', logTag(routeKey), `gen=${currentGen}`, `count=${steerCount}`, `blocks=${steerBlocks.length}`)
            currentPromise = acp.prompt(sid, steerBlocks, { timeout: 0 })
            return true
          }
        }

        // agy acp 收到跑中插话后会立即以 end_turn 结束前一条 RPC、把轮次控制权交棒给新一条；
        // 这里循环等待直到最后一条在途 prompt 真正收口，避免提前打绿头卡。
        let res
        try {
          while (true) {
            const watchedGen = currentGen
            const watchedPromise = currentPromise
            try {
              res = await watchedPromise
            } catch (err) {
              if (currentGen !== watchedGen) continue
              throw err
            }
            if (currentGen !== watchedGen) {
              log('[steer] 轮次已交接', logTag(routeKey), `from=${watchedGen}`, `to=${currentGen}`)
              continue
            }
            ts.steer = null
            break
          }
        } finally {
          ts.steer = null
        }
        const elapsedMs = Date.now() - ts.t0
        const elapsed = (elapsedMs / 1000).toFixed(1)

        if (res?.stopReason === 'cancelled') {
          await progress.onTurnCancel(routeKey, lockedCard({
            title: '已停止',
            body: '本轮已中断。',
            template: 'grey',
          }))
          log('[turn] 已取消', logTag(routeKey), `${elapsed}s`)
          return
        }

        // 零延迟读内存配额缓存贴进绿头标题；发完卡后再后台异步刷新并在有变化时原地回填
        const cachedQuotaTag = formatQuotaTag(peekQuotaCache()?.value, activeModelId)
        const endRes = await progress.onTurnEnd(routeKey, { turn, finalTag: cachedQuotaTag })
        if (!endRes.hasProse && !endRes.hadTools) {
          if (isCompact) {
            const afterUsage = acp.session(sid)?.contextUsage || null
            await progress.afterSend(routeKey, () => bridge.sendCard(chatId, compactDoneCard({
              elapsedSec: elapsed,
              beforeUsage,
              afterUsage,
            })))
          } else {
            await progress.afterSend(routeKey, () => bridge.sendTextCard(chatId, '_（无文本输出）_'))
          }
        }
        log('[turn] 完成', logTag(routeKey), `${elapsed}s`, res?.stopReason)

        // 真人长任务自动加急提醒（默认 ≥5 分钟）
        if (isUserTurn && cfg.longBuzzMs > 0 && elapsedMs >= cfg.longBuzzMs) {
          const openId = senderOf(routeKey)
          if (openId) {
            const mins = Math.max(1, Math.round(elapsedMs / 60_000))
            void bridge.buzz(chatId, openId, `跑完了，用时 ${mins} 分钟`).then((r) => {
              if (!r.ok) log('[buzz] 长任务提醒未生效', r.reason)
            }).catch(() => {})
          }
        }

        // 后台单飞刷新最新配额：原地更新绿头卡额度（不阻塞出卡）并顺手检查低额提醒
        if (endRes.finalCard?.msgId) {
          refreshQuotaAfterTurn(routeKey, activeModelId, {
            finalCard: endRes.finalCard,
            initialTag: cachedQuotaTag,
            checkLowQuota: isUserTurn,
          })
        } else if (isUserTurn) {
          maybeWarnLowQuota(routeKey, activeModelId)
        }
      } finally {
        if (restoreInfo) {
          const { sid: targetSid, prevModel, prevEffort, startEpoch } = restoreInfo
          const stillAlive = Boolean(acp.session(targetSid))
          const untouched = (modelManualEpoch.get(routeKey) || 0) === startEpoch
          if (stillAlive && untouched && prevModel) {
            try {
              if (currentModelId(acp.session(targetSid)) !== prevModel) {
                await acp.setConfig(targetSid, 'model', prevModel)
              }
              const curEff = currentEffort(acp.session(targetSid))
              if (prevEffort && curEff !== prevEffort) {
                await acp.setConfig(targetSid, 'thought_level', prevEffort)
              }
              log('[override] 已恢复原模型 →', logTag(routeKey), prevModel, prevEffort || '不分档')
            } catch (err) {
              log('[override] 恢复原模型失败', logTag(routeKey), err.message)
            }
          }
        }
      }
    })
  } catch (err) {
    log('[turn] 失败', logTag(routeKey), err.message)
    let errBody = friendlyError(err)
    if (/rate|429|quota|exceeded/i.test(String(err?.message || ''))) {
      const hint = await quotaHintOnError(activeModelId)
      if (hint) errBody = `${errBody}\n\n${hint}`
    }
    await progress.onTurnError(routeKey, errorCard({ body: errBody }))
  } finally {
    await rejectAllPending(routeKey, '本轮已结束')
    ts.busy = false
    touch(routeKey)
  }
}

// 错误话术：别把 stack 直接甩给主人，按类型给能动作的话
function friendlyError(err) {
  const msg = String(err?.message || err || '')
  const code = err?.code
  if (code === 'ETIMEDOUT' || /timeout|超时/i.test(msg)) {
    return '等太久了，agy 没在限时内返回。可以先 /stop，或换个说法再试。'
  }
  if (/agy 进程退出|EPIPE|ECONNRESET|write after end/i.test(msg)) {
    return 'agy 子进程断了，桥会自动拉起。稍等十几秒再发一次。'
  }
  if (/auth|401|403|unauthorized|token/i.test(msg)) {
    return 'agy 登录态可能失效，需要重新 OAuth 登录。'
  }
  if (/location|not supported|FAILED_PRECONDITION/i.test(msg)) {
    return 'Google 拒绝了当前地区访问，请检查账号地区与网络环境。'
  }
  if (/rate|429|quota|exceeded/i.test(msg)) {
    return '触到配额或限流了，等一会儿再试。'
  }
  return msg || '未知错误'
}

// /model、/effort、/sessions 发出去的交互卡记在这里，下次发新卡前先把上一张折叠掉；超时自动锁卡。
const cfgCards = new Map() // routeKey -> { msgId, timer }
const sessionPickers = new Map() // token -> { routeKey, sessions, currentId, ts }

function pruneSessionPickers() {
  const cutoff = Date.now() - 15 * 60_000
  for (const [k, v] of sessionPickers) {
    if (v.ts < cutoff) sessionPickers.delete(k)
  }
}

function takeCfgCard(routeKey) {
  const rec = cfgCards.get(routeKey)
  if (!rec) return ''
  if (rec.timer) clearTimeout(rec.timer)
  cfgCards.delete(routeKey)
  return rec.msgId || ''
}

async function sendCfgCard(routeKey, card) {
  const { chatId, lark: bridge } = routeInfo(routeKey)
  if (!bridge) return ''
  const prev = takeCfgCard(routeKey)
  if (prev) {
    await bridge.editCard(prev, lockedCard({
      title: '已换新卡',
      body: '这张不用了，看下面那张。',
    })).catch(() => {})
  }
  const id = await bridge.sendCard(chatId, card)
  if (id) {
    let timer = null
    if (cfg.cardTtlMs > 0) {
      timer = setTimeout(() => {
        const cur = cfgCards.get(routeKey)
        if (!cur || cur.msgId !== id) return
        cfgCards.delete(routeKey)
        void bridge.editCard(id, lockedCard({
          title: '卡片已过期',
          body: '请重发命令获取新卡片。',
          template: 'grey',
        })).catch(() => {})
      }, cfg.cardTtlMs)
      timer.unref?.()
    }
    cfgCards.set(routeKey, { msgId: id, timer })
  }
  return id
}

// 把选完的卡片折叠成一行结论。回调里直接返回折叠卡是最短的链路，
// 但这条链路偶尔不渲染，所以再用 API 补一刀（内容相同，幂等）。
function collapseCfgCard(routeKey, cardMsgId, locked) {
  const bridge = larkOf(routeKey)
  const target = takeCfgCard(routeKey) || cardMsgId
  if (!target || !bridge) return
  setTimeout(() => {
    bridge.editCard(target, locked).catch(() => {})
  }, 1500)
}

async function handleCommand(routeKey, raw) {
  const { appId, chatId, lark: bridge } = routeInfo(routeKey)
  if (!bridge) return true
  const [cmdRaw, ...restParts] = raw.split(/\s+/)
  const arg = restParts.join(' ').trim()
  const cmd = cmdRaw.slice(1).toLowerCase()

  if (cmd === 'help') {
    await bridge.sendCard(chatId, noticeCard({
      title: '可用命令',
      template: 'blue',
      body: [
        '`/model` 切模型',
        '`/effort` 切思考强度（按当前模型给可选档位）',
        '`/<模型别名> 任务` 单轮临时换模型最高档（如 `/opus 审方案`，跑完自动切回）',
        '`/clear` 换新会话（继承当前模型与强度）',
        '`/status` 看当前状态与主机水位',
        '`/stop` 停当前这一轮并清空排队（跑中发普通消息默认直接插话引导）',
        '`/usage` 看订阅配额与上下文占用',
        '`/resume`（或 `/sessions`）列出历史会话（支持翻页），点一条切回去',
        '`/rename 名字` 改会话标题',
        '`/bye` 会话归档收尾（由 agy skill 执行）',
        '',
        'agy 自带命令直接透传：`/goal` `/compact` `/plan` `/browser` 等',
      ].join('\n'),
    }))
    return true
  }

  if (cmd === 'model' || cmd === 'config') {
    const st = await getSession(routeKey)
    await sendCfgCard(routeKey, configCard({ session: acp.session(st.sessionId) }))
    return true
  }

  if (cmd === 'effort') {
    const st = await getSession(routeKey)
    const fresh = acp.session(st.sessionId)
    await sendCfgCard(routeKey, effortCard({ session: fresh, currentId: currentModelId(fresh) }))
    return true
  }

  if (cmd === 'sessions' || cmd === 'resume') {
    let list = []
    try {
      list = await acp.listSessions({ cwd: cfg.agyCwd })
    } catch (err) {
      await bridge.sendText(chatId, `取会话列表失败：${err.message}`)
      return true
    }
    const rec = store.get(routeKey)
    const { owners, origins, titles } = buildSessionMeta(routeKey)
    pruneSessionPickers()
    const token = randomUUID().slice(0, 8)
    sessionPickers.set(token, { routeKey, sessions: list, currentId: rec?.sessionId, ts: Date.now() })
    await sendCfgCard(routeKey, sessionsCard({ sessions: list, currentId: rec?.sessionId, owners, origins, titles, page: 1, token }))
    return true
  }

  if (cmd === 'clear') {
    await rejectAllPending(routeKey, '会话已清空')
    scheduler.cancel(routeKey)
    const curRec = store.get(routeKey)
    if ((active.get(routeKey)?.busy || scheduler.isBusy(routeKey)) && curRec?.sessionId) {
      await acp.cancel(curRec.sessionId).catch(() => {})
    }
    // 等正在加载中的同窗口会话收尾，避免并发新建/关闭竞态
    await sessionFlight.wait(routeKey).catch(() => {})
    const oldCfg = takeCfgCard(routeKey)
    if (oldCfg) {
      void bridge.editCard(oldCfg, lockedCard({ title: '已失效', body: '会话已清空。', template: 'grey' })).catch(() => {})
    }
    const rec = store.get(routeKey)
    if (rec?.senderId) lastSender.set(routeKey, rec.senderId)
    const oldSt = rec?.sessionId ? acp.session(rec.sessionId) : null
    const prevModel = currentModelId(oldSt) || rec?.model || null
    const prevEffort = (oldSt ? currentEffort(oldSt) : null) || rec?.effort || rec?.lastEffort || null
    const resolvedTitle = rec?.title || (rec?.sessionId ? store.titleOf(rec.sessionId) : '')
    const oldTitle = resolvedTitle ? `「${resolvedTitle}」` : (rec?.sessionId ? '当前会话' : '')
    if (rec?.sessionId) {
      if (sidToRoute.get(rec.sessionId) === routeKey) {
        await acp.closeSession(rec.sessionId).catch(() => {})
        sidToRoute.delete(rec.sessionId)
      }
    }
    store.clear(routeKey)
    const prefs = (prevModel || prevEffort) ? { model: prevModel, effort: prevEffort } : null
    const st = await getSession(routeKey, { prefs })
    const view = modelView(st)
    const effortLine = formatEffortText(st, view, currentEffort(st), prevEffort)
    const what = oldTitle ? `已清空${oldTitle}` : '已清空'
    await bridge.sendCard(chatId, lockedCard({
      title: '会话已清空',
      body: `${what}，已建新会话 \`${st.sessionId.slice(0, 8)}\`。当前模型：**${view.model}** · ${effortLine}`,
      template: 'indigo',
    }))
    return true
  }

  if (cmd === 'status') {
    const rec = store.get(routeKey)
    const st = rec?.sessionId ? acp.session(rec.sessionId) : null
    const view = modelView(st)
    const coldModel = !st && rec?.model ? modelNameById(rec.model) : '-'
    const coldAlias = !st && rec?.model ? modelAliasById(rec.model) : '-'
    const coldEffort = !st && rec?.effort ? (EFFORT_LABEL[rec.effort] || rec.effort) : ''
    const ts = active.get(routeKey)
    const lastAt = lastUsed.get(routeKey)
    const idleMin = lastAt ? Math.round((Date.now() - lastAt) / 60000) : null
    await bridge.sendCard(chatId, statusCard({
      title: rec?.title || (rec?.sessionId ? store.titleOf(rec.sessionId) : ''),
      botName: botLabel(appId),
      botCount: bots.size,
      sessionId: rec?.sessionId || '',
      alias: st ? modelAlias(st) : coldAlias,
      model: st ? (view.model || '-') : coldModel,
      effort: st ? (view.effort || '') : coldEffort,
      tier: st?.tier?.name || '',
      contextUsage: st?.contextUsage || null,
      busy: Boolean(ts?.busy || scheduler.isBusy(routeKey)),
      running,
      maxConcurrent: MAX_CONCURRENT,
      queued: waitQueue.length + scheduler.pendingCount(routeKey),
      sessionCount: sidToRoute.size,
      idleMin,
      idleMaxMin: Math.round(IDLE_MS / 60000),
      startedAt: localDateTimeStr(started),
    }))
    return true
  }

  if (cmd === 'stop') {
    const rejected = await rejectAllPending(routeKey, '已取消')
    const dropped = scheduler.cancel(routeKey)
    const rec = store.get(routeKey)
    const wasBusy = Boolean(active.get(routeKey)?.busy || scheduler.isBusy(routeKey))
    if (wasBusy && rec?.sessionId) {
      await acp.cancel(rec.sessionId).catch(() => {})
      const extra = dropped ? `（并清空 ${dropped} 条排队消息）` : ''
      await bridge.sendText(chatId, `已发送取消${extra}`)
    } else if (rejected || dropped) {
      await bridge.sendText(chatId, `已取消待处理项（交互 ${rejected} / 排队 ${dropped}）`)
    } else {
      await bridge.sendText(chatId, '当前没有在跑的任务')
    }
    return true
  }

  if (cmd === 'usage') {
    const rec = store.get(routeKey)
    const st = rec?.sessionId ? acp.session(rec.sessionId) : null
    // 配额走 `agy usage --json`，和当前会话有没有跑过无关，所以先取它
    const quota = await fetchQuota({ bin: cfg.agyBin })
    await bridge.sendCard(chatId, quotaCard({
      quota,
      turnUsage: st?.lastUsage,
      contextUsage: st?.contextUsage,
      tier: st?.tier?.name || '',
    }))
    return true
  }

  if (cmd === 'rename') {
    const clean = String(arg || '').trim().slice(0, 60)
    if (!clean) {
      await bridge.sendText(chatId, '用法：/rename 短名')
      return true
    }
    const rec = store.get(routeKey)
    if (!rec?.sessionId) {
      await bridge.sendText(chatId, '当前窗口还没有会话，先发一句话再改名')
      return true
    }
    store.setTitle(rec.sessionId, clean)
    store.patch(routeKey, { title: clean })
    await bridge.sendText(chatId, `标题已改为 ${clean}`)
    return true
  }

  // /bye 现在由 agy 侧的 bye skill 执行（已迁到 ~/.gemini/config/skills/bye/）。
  // 桥不拦，交给下面透传逻辑走正常一轮。

  // 其余的交给 agy：它能识别的斜杠命令直接透传
  return false
}

// 卡片按钮回调（支持 2.0/1.0 载荷；选完即折叠，不留旧卡）
async function onCardAction(appId, data) {
  const parsed = parseCardAction(data)
  const action = parsed.value
  const chatId = parsed.chatId
  const cardMsgId = parsed.messageId
  const act = action.act
  const routeKey = makeRouteKey(appId, chatId)
  const bridge = bots.get(appId)?.lark
  if (!bridge) return {}
  if (parsed.openId && chatId) rememberSender(routeKey, parsed.openId)
  const formKeys = Object.keys(parsed.formValue || {})
  log(
    '[card]',
    logTag(routeKey),
    `tag=${parsed.tag || '-'}`,
    `name=${parsed.name || '-'}`,
    `act=${act || '-'}`,
    `op=${action.op || '-'}`,
    ...(parsed.checked !== null ? [`checked=${parsed.checked}`] : []),
    ...(formKeys.length ? [`form=${formKeys.join(',')}`] : []),
    `msg=${cardMsgId ? cardMsgId.slice(-8) : '-'}`,
  )

  if (act === 'cfg_stay') {
    const locked = lockedCard({
      title: '未切换',
      body: action.id === 'thought_level' ? '保持当前思考强度。' : '保持当前模型。',
      template: 'grey',
    })
    collapseCfgCard(routeKey, cardMsgId, locked)
    return { toast: { type: 'info', content: '未切换' }, card: { type: 'raw', data: locked } }
  }

  if (act === 'cfg') {
    const applyCfg = async () => {
      const st = await getSession(routeKey)
      const sid = st.sessionId
      const prevRec = store.get(routeKey)
      const freshBefore = acp.session(sid) || st
      const prevEffort = currentEffort(freshBefore) || prevRec?.effort || prevRec?.lastEffort || null
      if (action.id === 'model' && action.v) {
        await acp.setConfig(sid, 'model', action.v)
        const afterModel = acp.session(sid) || freshBefore
        const want = resolveTargetEffort(afterModel, action.v, prevEffort)
        if (want && currentEffort(afterModel) !== want) {
          await acp.setConfig(sid, 'thought_level', want)
        }
        const finalEffort = currentEffort(acp.session(sid) || afterModel)
        log('[config] 模型 →', logTag(routeKey), action.v, '强度 →', finalEffort || '不分档')
      } else if (action.id === 'thought_level' && action.v) {
        await acp.setConfig(sid, 'thought_level', action.v)
        log('[config] 强度 →', logTag(routeKey), action.v)
      }
      const fresh = acp.session(sid)
      bumpModelEpoch(routeKey)
      saveSessionPrefs(routeKey, fresh)
      const view = modelView(fresh)
      const effort = currentEffort(fresh)
      const effortLine = formatEffortText(fresh, view, effort, action.id === 'model' ? prevEffort : null)
      const locked = lockedCard({
        title: action.id === 'thought_level' ? '强度已切换' : '模型已切换',
        body: `**${view.model}** · ${effortLine}`,
        template: 'turquoise',
      })
      const toastText = action.id === 'thought_level'
        ? `强度已切到 ${EFFORT_LABEL[action.v] || action.v}`
        : `模型已切到 ${view.model}（${view.effort || '不分档'}）`
      return { locked, toastText }
    }

    // 会话已热加载在内存时同步秒切；若会话已被空闲回收（需 loadSession），先回「正在切换」防撞飞书 3 秒回调超时
    const curRec = store.get(routeKey)
    const isWarm = Boolean(curRec?.sessionId && acp.session(curRec.sessionId) && !sessionFlight.has(routeKey))
    if (!isWarm) {
      const targetMsgId = takeCfgCard(routeKey) || cardMsgId
      setTimeout(async () => {
        try {
          const { locked } = await applyCfg()
          if (targetMsgId) await bridge.editCard(targetMsgId, locked).catch(() => {})
        } catch (err) {
          log('[config] 切换失败', logTag(routeKey), action.id, action.v, err.message)
          if (targetMsgId) {
            await bridge.editCard(targetMsgId, lockedCard({
              title: '切换失败',
              body: `切换失败：${err.message}`,
              template: 'red',
            })).catch(() => {})
          }
        }
      }, 0)
      const switching = lockedCard({
        title: '正在切换',
        body: action.id === 'thought_level' ? '正在恢复会话并切换思考强度…' : '正在恢复会话并切换模型…',
        template: 'blue',
      })
      return { toast: { type: 'info', content: '正在切换' }, card: { type: 'raw', data: switching } }
    }

    try {
      const { locked, toastText } = await applyCfg()
      collapseCfgCard(routeKey, cardMsgId, locked)
      return { toast: { type: 'success', content: toastText }, card: { type: 'raw', data: locked } }
    } catch (err) {
      log('[config] 切换失败', logTag(routeKey), action.id, action.v, err.message)
      return { toast: { type: 'error', content: `切换失败：${err.message}` } }
    }
  }

  if (act === 'sessions_page') {
    const cache = action.token ? sessionPickers.get(String(action.token)) : null
    if (!cache || cache.routeKey !== routeKey) return { toast: { type: 'info', content: '卡片已过期，请重发 /resume' } }
    const page = Number(action.p) || 1
    const { owners, origins, titles } = buildSessionMeta(routeKey)
    const card = sessionsCard({
      sessions: cache.sessions,
      currentId: cache.currentId,
      owners,
      origins,
      titles,
      page,
      token: String(action.token),
    })
    return { toast: { type: 'info', content: `第 ${page} 页` }, card: { type: 'raw', data: card } }
  }

  if (act === 'resume_stay') {
    const locked = lockedCard({ title: '未切换', body: '留在当前会话。', template: 'grey' })
    collapseCfgCard(routeKey, cardMsgId, locked)
    return { toast: { type: 'info', content: '留在当前会话' }, card: { type: 'raw', data: locked } }
  }

  if (act === 'resume') {
    const sid = action.v
    if (!sid) return { toast: { type: 'error', content: '会话号缺失' } }
    const ts = turnState(routeKey)
    if (ts.busy || scheduler.isBusy(routeKey)) return { toast: { type: 'error', content: '这一轮还没跑完，先 /stop' } }
    const holder = activeHolderOf(sid, routeKey)
    if (holder) {
      const state = holder.busy ? '运行中' : '占用'
      return { toast: { type: 'error', content: `该会话正由「${holder.botName}」${state}，请先在那边 /clear 释放` } }
    }
    const targetMsgId = takeCfgCard(routeKey) || cardMsgId

    // 先在 3 秒回调窗内原地折叠成「正在切换」，loadSession 放后台在单飞锁内完成后定格结果卡
    setTimeout(async () => {
      try {
        let prevEffort = null
        const fresh = await sessionFlight.run(routeKey, async () => {
          await ensureAgy()
          // 再次校验防并发切入同一会话
          const again = activeHolderOf(sid, routeKey)
          if (again) {
            throw new Error(`该会话已被「${again.botName}」占用`)
          }
          const prevRec = store.get(routeKey)
          const prevSt = prevRec?.sessionId ? acp.session(prevRec.sessionId) : null
          const prevModel = currentModelId(prevSt) || prevRec?.model || null
          prevEffort = (prevSt ? currentEffort(prevSt) : null) || prevRec?.effort || prevRec?.lastEffort || null
          if (prevRec?.sessionId && prevRec.sessionId !== sid && sidToRoute.get(prevRec.sessionId) === routeKey) {
            await acp.closeSession(prevRec.sessionId).catch(() => {})
            sidToRoute.delete(prevRec.sessionId)
          }
          // 清理已停用 bot 遗留的同 sessionId 记录
          for (const stale of store.findBySessionId(sid, primaryAppId)) {
            if (stale.key !== routeKey && !bots.has(stale.appId)) store.clear(stale.key)
          }
          const st = await acp.loadSession(sid, { cwd: cfg.agyCwd, mcpServers: mcpServersFor(routeKey) })
          sidToRoute.set(sid, routeKey)
          const title = store.titleOf(sid) || action.title || st?.title || ''
          store.set(routeKey, { sessionId: sid, title })
          await acp.waitForCommands(sid, { timeout: 3000 })
          const inheritedModel = prevModel || currentModelId(st)
          const inheritedEffort = prevEffort || currentEffort(st)
          const inheritedPrefs = (inheritedModel || inheritedEffort)
            ? { model: inheritedModel, effort: inheritedEffort }
            : null
          await applySessionDefaults(sid, inheritedPrefs)
          const cur = acp.session(sid) || st
          bumpModelEpoch(routeKey)
          saveSessionPrefs(routeKey, cur)
          touch(routeKey)
          return cur
        })
        const title = store.titleOf(sid) || action.title || fresh?.title || ''
        const view = modelView(fresh)
        const effort = currentEffort(fresh)
        const effortLine = formatEffortText(fresh, view, effort, prevEffort)
        log('[session] 切到', logTag(routeKey), sid.slice(0, 8), currentModelId(fresh) || '-', effort || '不分档')
        if (targetMsgId) {
          await bridge.editCard(targetMsgId, lockedCard({
            title: '已切换',
            body: `已切到会话 ${title ? `「${title}」` : ''}\`${sid.slice(0, 8)}\`。当前模型：**${view.model}** · ${effortLine}`,
            template: 'turquoise',
          })).catch(() => {})
        }
      } catch (err) {
        log('[session] 切换失败', logTag(routeKey), sid.slice(0, 8), err.message)
        if (targetMsgId) {
          await bridge.editCard(targetMsgId, lockedCard({
            title: '切不过去',
            body: `切换失败：${err.message}`,
            template: 'red',
          })).catch(() => {})
        }
      }
    }, 0)

    const switching = lockedCard({
      title: '正在切换',
      body: `正在切到会话 \`${sid.slice(0, 8)}\`…`,
      template: 'blue',
    })
    return { toast: { type: 'info', content: '正在切换' }, card: { type: 'raw', data: switching } }
  }

  if (act === 'approve' || act === 'deny') {
    const st = turnState(routeKey)
    const item = st.pending.get(String(action.req))
    if (!item) return { toast: { type: 'error', content: '这条请求已失效' } }
    st.pending.delete(String(action.req))
    clearPendingTimers(item)
    const allow = act === 'approve'
    if (!allow && item.toolCallId) {
      progress.onToolRejected(routeKey, item.toolCallId)
    }
    acp.respond(item.msg.id, { outcome: { outcome: 'selected', optionId: allow ? 'allow' : 'reject' } })
    const locked = lockedCard({
      title: allow ? '已允许' : '已拒绝',
      body: `\`${item.name || '工具'}\`\n\n\`\`\`bash\n${String(item.command || '').slice(0, 800)}\n\`\`\``,
      template: allow ? 'green' : 'grey',
    })
    if (cardMsgId) {
      setTimeout(() => {
        bridge.editCard(cardMsgId, locked).catch(() => {})
      }, 1500)
    }
    return {
      toast: { type: allow ? 'success' : 'info', content: allow ? '已允许' : '已拒绝' },
      card: { type: 'raw', data: locked },
    }
  }

  if (act === 'ask' || (!act && askManager.canHandle(routeKey, parsed))) {
    return askManager.handleCardAction(routeKey, parsed)
  }

  return {}
}

// ---------- 重启预热与带遗言续跑（支持多 bot） ----------
async function announceRestart() {
  const saved = store.list(primaryAppId)
  const warmed = []
  for (const item of saved) {
    if (!item.chatId || !item.sessionId || !bots.has(item.appId)) continue
    try {
      const st = await getSession(item.key)
      warmed.push({
        key: item.key,
        appId: item.appId,
        chatId: item.chatId,
        sessionId: st.sessionId,
        title: item.title || '',
        model: modelName(st),
      })
    } catch (err) {
      log('[restart] 预热跳过', logTag(item.key), err?.message || err)
    }
  }

  const cont = takeContinueFile(cfg.continueFile)
  log(
    '[restart] continue read',
    cont.file,
    `ok=${cont.ok}`,
    `reason=${cont.reason || '-'}`,
    cont.bytes === undefined ? '' : `bytes=${cont.bytes}`,
    `warmed=${warmed.length}`,
  )

  let targetRouteKey = ''
  if (cont.ok) {
    if (cont.chatId) {
      if (cont.chatId.includes('::')) {
        targetRouteKey = cont.chatId
      } else {
        const matches = warmed.filter((w) => w.chatId === cont.chatId)
        if (matches.length === 1) {
          targetRouteKey = matches[0].key
        } else if (matches.length > 1) {
          targetRouteKey = (matches.find((w) => w.appId === primaryAppId) || matches[0]).key
        } else {
          targetRouteKey = makeRouteKey(primaryAppId, cont.chatId)
        }
      }
    } else if (warmed.length === 1) {
      targetRouteKey = warmed[0].key
      log('[restart] continue target from single warmed chat', logTag(targetRouteKey))
    } else {
      log('[restart] continue skipped: no target chat (warmed=' + warmed.length + ')')
    }
  }

  // 每个会话独立兜错发重启公告卡；命中续跑目标会话时附带续跑指令，随后异步触发 runTurn
  let sent = 0
  let notifiedTarget = false
  for (const item of warmed) {
    const bridge = larkOf(item.key)
    if (!bridge) continue
    const bits = [
      item.title ? `会话「${item.title}」` : `会话 \`${item.sessionId.slice(0, 8)}\``,
      item.model && item.model !== '-' ? `模型 **${item.model}**` : '',
    ].filter(Boolean).join(' · ')
    let body = `${bits} · 已接上，直接说话就行。`
    if (cont.ok && targetRouteKey && item.key === targetRouteKey) {
      body += `\n---\n**续跑指令**\n${cont.text}`
      notifiedTarget = true
    }
    const cardTitle = bots.size > 1 ? `agy 已重启 · ${botLabel(item.appId)}` : 'agy 已重启'
    try {
      await bridge.sendCard(item.chatId, lockedCard({
        title: cardTitle,
        template: 'turquoise',
        body,
      }))
      sent += 1
    } catch (err) {
      log('[restart] announce skip', logTag(item.key), err?.message || err)
    }
  }

  if (cont.ok && targetRouteKey && !notifiedTarget) {
    const { appId, chatId, lark: bridge } = routeInfo(targetRouteKey)
    if (bridge) {
      const cardTitle = bots.size > 1 ? `agy 已重启 · ${botLabel(appId)}` : 'agy 已重启'
      try {
        await bridge.sendCard(chatId, lockedCard({
          title: cardTitle,
          template: 'turquoise',
          body: `已重启，准备执行续跑指令。\n---\n**续跑指令**\n${cont.text}`,
        }))
        sent += 1
      } catch (err) {
        log('[restart] target announce skip', logTag(targetRouteKey), err?.message || err)
      }
    }
  }

  log('[restart] announce sent', `chats=${sent}/${warmed.length}`)

  if (cont.ok && targetRouteKey && larkOf(targetRouteKey)) {
    log('[restart] continue ->', logTag(targetRouteKey), cont.text.slice(0, 80))
    scheduler.enqueue(targetRouteKey, {
      text: cont.text,
      blocks: [],
      override: null,
      hasAttachment: false,
      isUserTurn: false,
    })
  }
}

// ---------- 启动 ----------
async function main() {
  const { port } = await outboundMcp.start()
  const botSummary = [...bots.values()].map((b) => (b.name ? `${b.name}(${b.appId})` : b.appId)).join(', ')
  log(
    '=== agy 飞书桥启动 ===',
    `bots=${bots.size}`,
    `[${botSummary}]`,
    `cwd=${cfg.agyCwd}`,
    `mcp=${[...baseMcpServers.map((s) => s.name), 'feishu'].join('+')}`,
    `outbound=127.0.0.1:${port}`,
  )
  log('[boot]', `并发上限=${MAX_CONCURRENT}`, `空闲回收=${Math.round(IDLE_MS / 60000)}min`, `pid=${process.pid}`)

  await ensureAgy()
  startIdleReaper()
  // 启动后后台预热一次配额缓存，让首轮 Done 卡也能 0ms 带上 5h/wk 比例
  void fetchQuota({ bin: cfg.agyBin, timeoutMs: 12_000 }).catch(() => {})

  let startedBots = 0
  for (const bot of bots.values()) {
    try {
      await bot.lark.fetchBotInfo()
      if (!bot.name && bot.lark.botName) bot.name = bot.lark.botName
      log('[lark] bot 就绪', `appId=${bot.appId}`, `name=${botLabel(bot.appId)}`, `open_id=${bot.lark.botOpenId}`)
      await bot.lark.start({
        onMessage: (m) => onMessage(bot.appId, m).catch((e) => log('[onMessage] 失败', botLabel(bot.appId), e.message)),
        onCardAction: (d) => onCardAction(bot.appId, d),
        onReconnecting: () => log('[lark] WS 重连中', botLabel(bot.appId)),
        onError: (err) => log('[lark] WS 放弃', botLabel(bot.appId), err?.message || err),
      })
      log('[lark] WS 已启动', botLabel(bot.appId))
      startedBots += 1
    } catch (err) {
      log('[lark] bot 启动失败', bot.appId, err?.message || err)
    }
  }

  if (startedBots === 0) {
    throw new Error('所有飞书 bot 均启动失败')
  }

  void announceRestart().catch((err) => {
    log('[restart] announce 异常', err?.message || err)
  })
}

function shutdown(sig) {
  shuttingDown = true
  log(`收到 ${sig}，收尾`)
  store.flush()
  outboundMcp.close().catch(() => {})
  acp.close()
  for (const b of bots.values()) b.lark.stop()
  process.exit(0)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

main().catch((err) => {
  log('启动失败', err?.stack || err?.message || String(err))
  process.exit(1)
})
