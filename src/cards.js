// 飞书卡片模板（全线 Schema 2.0）。
// 原则：不用 emoji，状态靠颜色和文字区分；选完即折叠，不留可重复点击的旧卡。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { cpus, hostname, loadavg } from 'node:os'
import { EFFORT_LABEL, MODEL_ALIASES, currentEffort, effortsFor, flattenModelOptions, groupModels, modelName } from './models.js'
import { fmtPct, fmtReset } from './usage.js'

const MAX_BODY = 12000

export function truncate(text, limit = MAX_BODY) {
  const s = String(text ?? '')
  if (s.length <= limit) return s
  return `${s.slice(0, limit)}\n\n…（已截断，原文 ${s.length} 字）`
}

function md(content, extra = {}) {
  return { tag: 'markdown', content: truncate(content), ...extra }
}

function safeId(token) {
  return String(token || 'x').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'x'
}

function eid(prefix, token, idx) {
  const tail = idx === undefined ? '' : `_${idx}`
  return `${prefix}_${safeId(token)}${tail}`.slice(0, 20)
}

function card2({ title, template = 'blue', subtitle, icon, tags, elements, widthMode }) {
  const config = { update_multi: true }
  if (widthMode) config.width_mode = widthMode
  const card = {
    schema: '2.0',
    config,
    body: { elements: elements?.length ? elements : [md('_空_')] },
  }
  if (title) {
    card.header = {
      title: { tag: 'plain_text', content: title },
      template,
      ...(subtitle ? { subtitle: { tag: 'plain_text', content: subtitle } } : {}),
      ...(icon ? { icon } : {}),
      ...(tags?.length ? { text_tag_list: tags } : {}),
    }
  }
  return card
}

function buttonGrid(buttons, perRow = 2) {
  const rows = []
  for (let i = 0; i < buttons.length; i += perRow) {
    const slice = buttons.slice(i, i + perRow)
    const columns = slice.map((btn) => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      vertical_align: 'top',
      elements: [btn],
    }))
    while (columns.length < perRow && buttons.length > 1) {
      columns.push({ tag: 'column', width: 'weighted', weight: 1, elements: [] })
    }
    rows.push({
      tag: 'column_set',
      flex_mode: perRow === 2 ? 'bisect' : perRow === 3 ? 'trisect' : 'stretch',
      horizontal_spacing: '8px',
      columns,
    })
  }
  return rows
}

function callbackButton({ id, text, type = 'default', value, disabled = false, width }) {
  const btn = {
    tag: 'button',
    element_id: id,
    type,
    disabled,
    text: { tag: 'plain_text', content: String(text || '').slice(0, 80) },
  }
  if (width) btn.width = width
  if (!disabled && value) {
    btn.behaviors = [{ type: 'callback', value }]
  }
  return btn
}

// 解析飞书 2.0 / 1.0 卡片回调载荷（兼容 form_value 对象/JSON串、input_value 与 checker checked）
export function parseCardAction(data) {
  const event = data?.event ?? data
  const action = event?.action ?? {}
  let value = action.value ?? {}
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { value = { raw: value } }
  }
  if (!value || typeof value !== 'object') value = {}
  let formValue = action.form_value
  if (typeof formValue === 'string') {
    try { formValue = JSON.parse(formValue) } catch { formValue = {} }
  }
  if (!formValue || typeof formValue !== 'object') formValue = {}
  let checked = null
  if (typeof action.checked === 'boolean') checked = action.checked
  else if (action.checked === 'true') checked = true
  else if (action.checked === 'false') checked = false
  return {
    openId: event?.operator?.open_id ?? event?.open_id ?? '',
    chatId: event?.context?.open_chat_id ?? event?.open_chat_id ?? '',
    messageId: event?.context?.open_message_id ?? event?.open_message_id ?? '',
    value,
    formValue,
    inputValue: typeof action.input_value === 'string' ? action.input_value : '',
    checked,
    tag: action.tag || '',
    name: action.name || '',
  }
}

export function formField(action, name) {
  const raw = action?.formValue?.[name]
  if (typeof raw === 'string') return raw.trim()
  if (raw && typeof raw === 'object') {
    if (typeof raw.value === 'string') return raw.value.trim()
    if (typeof raw.input_value === 'string') return raw.input_value.trim()
  }
  if (typeof action?.inputValue === 'string') return action.inputValue.trim()
  return ''
}

function isChecked(raw) {
  if (raw === true || raw === 1 || raw === 'true' || raw === '1') return true
  if (raw && typeof raw === 'object') {
    if (raw.checked === true || raw.value === true) return true
  }
  return false
}

// 从 2.0 表单勾选框（pick_0, pick_1...）提取用户选中的项
export function checkedPicks(action, items) {
  const form = action?.formValue || {}
  const out = []
  for (let i = 0; i < (items || []).length; i++) {
    if (isChecked(form[`pick_${i}`])) out.push(items[i])
  }
  return out
}

export function errorCard({ title = '出错了', body }) {
  return card2({
    title,
    template: 'red',
    elements: [md(body || '_未知错误_')],
  })
}

export function lockedCard({ title, body, template = 'grey' }) {
  return card2({
    title: title || '已完成',
    template,
    elements: [md(body || '_已收起_')],
  })
}

export function compactDoneCard({ elapsedSec = '', beforeUsage = null, afterUsage = null } = {}) {
  const sec = elapsedSec ? `，用时 ${elapsedSec}s` : ''
  const lines = [`已生成压缩摘要${sec}。`]
  const hasBefore = Boolean(beforeUsage?.size)
  const hasAfter = Boolean(afterUsage?.size)
  if (hasBefore && hasAfter && afterUsage.used !== beforeUsage.used) {
    lines.push(
      `上下文：${formatTokensK(beforeUsage.used)} (${pctOf(beforeUsage.used, beforeUsage.size)}%) → `
      + `${formatTokensK(afterUsage.used)} (${pctOf(afterUsage.used, afterUsage.size)}%)`,
    )
  } else if (hasAfter && !hasBefore) {
    lines.push(
      `当前上下文：${formatTokensK(afterUsage.used)} / ${formatTokensK(afterUsage.size)} `
      + `(${pctOf(afterUsage.used, afterUsage.size)}%)`,
    )
  } else {
    lines.push('最新上下文占用将在下一轮对话刷新。')
  }
  return lockedCard({
    title: '上下文已压缩',
    body: lines.join('\n'),
    template: 'green',
  })
}

export function noticeCard({ title, body, template = 'grey', fields = [] }) {
  const elements = []
  if (body) elements.push(md(body))
  if (fields.length) {
    for (let i = 0; i < fields.length; i += 2) {
      const slice = fields.slice(i, i + 2)
      const columns = slice.map((f) => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'top',
        elements: [md(`**${f.label}**\n${f.value}`)],
      }))
      if (columns.length === 1) {
        columns.push({ tag: 'column', width: 'weighted', weight: 1, elements: [] })
      }
      elements.push({ tag: 'column_set', flex_mode: 'bisect', columns })
    }
  }
  return card2({ title: title || '提示', template, elements })
}

// 高危审批卡（2.0 橙头卡）
export function approvalCard({ title, command, cwd, requestId, toolName, reason, autoReviewReason }) {
  const req = String(requestId || '')
  const metaParts = [`<font color='red'>**危险操作，默认拒绝**</font>`]
  if (toolName) metaParts.push(`<font color='grey'>工具：\`${toolName}\`</font>`)
  if (reason) metaParts.push(`<font color='grey'>触发：\`${reason}\`</font>`)
  if (autoReviewReason) {
    const safeAuto = String(autoReviewReason).replace(/[`\r\n]+/g, ' ').trim()
    if (safeAuto) metaParts.push(`<font color='grey'>AGY 升级：\`${truncate(safeAuto, 160)}\`</font>`)
  }

  const elements = [
    md(metaParts.join('　')),
    { tag: 'hr' },
    md('```bash\n' + truncate(command, 2000) + '\n```'),
  ]
  if (cwd) {
    elements.push(md(`<font color='grey'>工作目录：${cwd}</font>`))
  }
  elements.push(
    ...buttonGrid([
      callbackButton({
        id: eid('deny', req),
        text: '拒绝',
        type: 'default',
        value: { act: 'deny', req },
      }),
      callbackButton({
        id: eid('allow', req),
        text: '允许这一次',
        type: 'danger',
        value: { act: 'approve', req, once: '1' },
      }),
      callbackButton({
        id: eid('always', req),
        text: '始终允许',
        type: 'default',
        value: { act: 'approve', req },
      }),
    ], 3),
    md(`<font color='grey'>超时未选按拒绝处理。</font>`),
  )

  return card2({
    title: title || '高危操作待确认',
    template: 'orange',
    elements,
  })
}

function optOf(session, id) {
  return session?.configOptions?.find((c) => c.id === id)
}

const MODEL_COLLAPSE_THRESHOLD = 12

function modelGroupHeading(g) {
  const title = g.color && g.color !== 'grey'
    ? `<font color='${g.color}'>**${g.title}**</font>`
    : `**${g.title}**`
  const meta = [`${g.items.length} 个`, g.hint].filter(Boolean).join(' · ')
  return `${title}　<font color='grey'>${meta}</font>`
}

function modelOptionButton(o, idx, current) {
  const isCur = o.value === current
  const alias = MODEL_ALIASES[o.value]
  const base = o.name || o.value
  const label = `${isCur ? '* ' : ''}${base}${alias ? ` · /${alias}` : ''}`
  return callbackButton({
    id: `mdl_${idx}_${safeId(o.value || idx)}`.slice(0, 20),
    text: label,
    type: isCur ? 'primary_filled' : 'default',
    width: 'fill',
    value: { act: 'cfg', id: 'model', v: o.value },
  })
}

// 模型选择卡（2.0 宽版蓝头 + 按系列分组 + 单列全宽按钮防截断；模型超过 12 个时非当前组自动折叠）
export function configCard({ session }) {
  const model = optOf(session, 'model')
  const current = model?.currentValue
  const curEffort = currentEffort(session)
  const groups = groupModels(model?.options || [], current)
  const total = groups.reduce((n, g) => n + g.items.length, 0)
  const useCollapsible = groups.length > 1 && total > MODEL_COLLAPSE_THRESHOLD
  const hasAnyCurrent = groups.some((g) => g.hasCurrent)

  const effortSuffix = curEffort ? ` · 强度 \`${EFFORT_LABEL[curEffort] || curEffort}\`` : ''
  const elements = [
    md(`当前 **${modelName(session)}**${effortSuffix}。点一个切换，本会话记住。`),
  ]

  let seq = 0
  if (groups.length) {
    groups.forEach((g, gi) => {
      const buttons = g.items.map((o) => modelOptionButton(o, seq++, current))
      if (useCollapsible) {
        elements.push({
          tag: 'collapsible_panel',
          element_id: eid('mg', g.key, gi),
          expanded: g.hasCurrent || (!hasAnyCurrent && gi === 0),
          background_color: 'grey-50',
          border: { color: 'grey', corner_radius: '5px' },
          vertical_spacing: '6px',
          padding: '8px 10px',
          header: {
            title: { tag: 'markdown', content: modelGroupHeading(g) },
            vertical_align: 'center',
            icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
            icon_position: 'right',
            icon_expanded_angle: -180,
          },
          elements: buttons,
        })
      } else {
        elements.push(
          { tag: 'hr' },
          md(modelGroupHeading(g)),
          ...buttons,
        )
      }
    })
  } else {
    elements.push({ tag: 'hr' }, md('_当前没有可切换的模型_'))
  }

  elements.push(
    { tag: 'hr' },
    callbackButton({
      id: eid('mstay', current || '0'),
      text: '都不选，保持当前',
      type: 'default',
      width: 'fill',
      value: { act: 'cfg_stay', id: 'model' },
    }),
    md(`<font color='grey'>换模型会尽量沿用当前思考强度（不支持时自动切到最相近档位）；带别名可直接单轮临时调用（如 /opus）。</font>`),
  )

  return card2({
    title: '切换模型',
    template: 'blue',
    tags: total
      ? [{ tag: 'text_tag', text: { tag: 'plain_text', content: `${total} 个模型` }, color: 'neutral' }]
      : [],
    widthMode: 'fill',
    elements,
  })
}

// 强度卡（2.0 蓝头，只列当前模型真实支持档位）
export function effortCard({ session, currentId }) {
  const available = effortsFor(session, currentId)
  const cur = optOf(session, 'thought_level')?.currentValue
  const label = flattenModelOptions(optOf(session, 'model')?.options).find((o) => o.value === currentId)?.name || modelName(session)

  const elements = [
    md(`模型 **${label}**　当前强度 \`${cur || '-'}\``),
  ]

  if (available.length) {
    elements.push(
      { tag: 'hr' },
      ...buttonGrid(
        available.map((e, i) => callbackButton({
          id: eid('eff', e, i),
          text: `${e === cur ? '* ' : ''}${EFFORT_LABEL[e] || e}`,
          type: e === cur ? 'primary' : 'default',
          value: { act: 'cfg', id: 'thought_level', v: e },
        })),
        available.length <= 3 ? available.length : 2,
      ),
      { tag: 'hr' },
      callbackButton({
        id: eid('estay', cur || '0'),
        text: '都不选，保持当前',
        type: 'default',
        value: { act: 'cfg_stay', id: 'thought_level' },
      }),
      md(`<font color='grey'>只影响当前会话；换模型或 /clear、/resume 会尽量沿用当前思考强度。</font>`),
    )
  } else {
    elements.push(md('_这个模型不分思考强度_'))
  }

  return card2({
    title: '思考强度',
    template: 'blue',
    elements,
  })
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

// /sessions 卡片时间：UTC ISO 转本机时区相对/可读时间
export function formatSessionTime(iso, nowMs = Date.now()) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16).replace('T', ' ')
  const diff = nowMs - d.getTime()
  if (diff >= 0 && diff < 60_000) return '刚刚'
  if (diff >= 0 && diff < 3600_000) return `${Math.floor(diff / 60_000)}m前`
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  const now = new Date(nowMs)
  if (d.toDateString() === now.toDateString()) return `今天 ${hm}`
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (d.toDateString() === yesterday.toDateString()) return `昨天 ${hm}`
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
}

// 历史会话选择卡（2.0 蓝头 + 分页 + 来源/占用提示 + 保持当前）
export function sessionsCard({
  sessions,
  currentId,
  owners = {},
  origins = {},
  titles = {},
  page = 1,
  pageSize = 8,
  token = 's',
}) {
  const all = Array.isArray(sessions) ? sessions : []
  const total = all.length
  if (total === 0) {
    return lockedCard({
      title: '历史会话',
      template: 'grey',
      body: '_还没有历史会话_',
    })
  }

  const pages = Math.max(1, Math.ceil(total / pageSize))
  const curPage = Math.min(pages, Math.max(1, Number.parseInt(page, 10) || 1))
  const start = (curPage - 1) * pageSize
  const slice = all.slice(start, start + pageSize)

  const elements = [
    md(`<font color='grey'>点一条切过去，历史会被接上。</font>`),
  ]

  for (let i = 0; i < slice.length; i++) {
    const s = slice[i]
    const n = start + i + 1
    const isCur = s.sessionId === currentId
    const owner = !isCur && s.sessionId ? owners?.[s.sessionId] : null
    const originName = s.sessionId ? origins?.[s.sessionId] : ''
    const occupied = Boolean(owner)
    const when = formatSessionTime(s.updatedAt)
    const rawTitle = (s.sessionId ? titles?.[s.sessionId] : '') || s.title || ''
    const title = (rawTitle || '未命名').slice(0, 32)
    const btnText = occupied
      ? `[占用] ${n}. ${title}`
      : `${isCur ? '* ' : ''}${n}. ${title}`
    elements.push(callbackButton({
      id: eid('sb', token, i),
      text: btnText,
      type: isCur ? 'primary' : 'default',
      disabled: occupied,
      value: occupied ? null : { act: 'resume', v: s.sessionId, title: rawTitle },
    }))
    const ownerTag = owner
      ? (owner.busy ? `运行中：${owner.botName || '其他窗口'}` : `占用：${owner.botName || '其他窗口'}`)
      : ''
    const originTag = !owner && originName ? `来自 ${originName}` : ''
    const meta = [when, s.sessionId?.slice(0, 8), isCur ? '当前' : '', ownerTag, originTag].filter(Boolean).join(' · ')
    if (meta) elements.push(md(`<font color='grey'>${meta}</font>`))
  }

  if (pages > 1) {
    elements.push(
      { tag: 'hr' },
      md(`<font color='grey'>第 ${curPage}/${pages} 页 · 共 ${total} 条</font>`),
      ...buttonGrid([
        callbackButton({
          id: eid('sp', token),
          text: '上一页',
          disabled: curPage <= 1,
          value: curPage > 1 ? { act: 'sessions_page', p: curPage - 1, token } : null,
        }),
        callbackButton({
          id: eid('sn', token),
          text: '下一页',
          disabled: curPage >= pages,
          value: curPage < pages ? { act: 'sessions_page', p: curPage + 1, token } : null,
        }),
      ], 2),
    )
  }

  elements.push(
    { tag: 'hr' },
    callbackButton({
      id: eid('sstay', token),
      text: '都不选，留在当前',
      type: 'default',
      value: { act: 'resume_stay' },
    }),
  )

  return card2({
    title: '选择会话',
    template: 'blue',
    elements,
  })
}

// ── 瓦片指标组件（/status 与 /usage 共用） ─────────────────────────────────

function formatTokensK(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return '?'
  const k = v / 1000
  if (k < 10) return `${k.toFixed(1).replace(/\.0$/, '')}K`
  return `${Math.round(k)}K`
}

function formatBytes(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return '?'
  if (v >= 1024 ** 3) {
    const g = v / 1024 ** 3
    return `${g >= 10 ? g.toFixed(0) : g.toFixed(1)}G`
  }
  if (v >= 1024 ** 2) {
    const m = v / 1024 ** 2
    return `${m >= 10 ? m.toFixed(0) : m.toFixed(1)}M`
  }
  return `${Math.round(v / 1024)}K`
}

function pctOf(used, total) {
  if (!total) return 0
  return Math.max(0, Math.round((used / total) * 100))
}

function toneOf(pct) {
  if (pct == null || !Number.isFinite(pct)) return 'neutral'
  if (pct >= 90) return 'red'
  if (pct >= 70) return 'orange'
  return 'green'
}

function remainToneOf(fraction) {
  if (fraction == null || !Number.isFinite(fraction)) return 'neutral'
  if (fraction <= 0.1) return 'red'
  if (fraction <= 0.3) return 'orange'
  return 'green'
}

export function collectHost() {
  let mem = { total: 0, used: 0, avail: 0 }
  try {
    const txt = readFileSync('/proc/meminfo', 'utf8')
    const get = (k) => {
      const m = txt.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))
      return m ? Number(m[1]) * 1024 : 0
    }
    const total = get('MemTotal')
    const avail = get('MemAvailable') || get('MemFree')
    mem = { total, used: Math.max(0, total - avail), avail }
  } catch {}

  let disk = { total: 0, used: 0, avail: 0 }
  try {
    const out = execFileSync('df', ['-k', '/'], { encoding: 'utf8' })
    const line = out.trim().split('\n')[1]
    if (line) {
      const parts = line.trim().split(/\s+/)
      disk = {
        total: Number(parts[1] || 0) * 1024,
        used: Number(parts[2] || 0) * 1024,
        avail: Number(parts[3] || 0) * 1024,
      }
    }
  } catch {}

  const n = Math.max(1, cpus().length)
  const [l1] = loadavg()
  return {
    hostname: hostname(),
    mem,
    disk,
    cpu: { n, pct: Math.round((l1 / n) * 100) },
  }
}

function tileElements({ label, value, hint, color }) {
  const elements = [
    {
      tag: 'div',
      text: {
        tag: 'plain_text',
        content: String(label),
        text_size: 'notation',
        text_align: 'center',
        text_color: 'grey',
      },
    },
    {
      tag: 'div',
      text: {
        tag: 'plain_text',
        content: String(value),
        text_size: 'heading',
        text_align: 'center',
        text_color: 'default',
      },
    },
  ]
  if (hint) {
    elements.push({
      tag: 'markdown',
      content: `<text_tag color='${color || 'neutral'}'>${hint}</text_tag>`,
      text_align: 'center',
      text_size: 'notation',
    })
  }
  return elements
}

function metricRow(items, margin = '8px 0 0 0') {
  return {
    tag: 'column_set',
    flex_mode: items.length <= 2 ? 'bisect' : 'trisect',
    horizontal_spacing: '8px',
    horizontal_align: 'center',
    margin,
    columns: items.map((item) => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      background_style: 'grey',
      padding: '8px',
      vertical_spacing: '4px',
      vertical_align: 'top',
      elements: tileElements(item),
    })),
  }
}

// /status 2.0 瓦片卡片
export function statusCard({
  title,
  botName = '',
  botCount = 1,
  sessionId,
  alias,
  model,
  effort,
  tier,
  contextUsage,
  busy = false,
  running = 0,
  maxConcurrent = 3,
  queued = 0,
  sessionCount = 0,
  idleMin = null,
  idleMaxMin = 30,
  startedAt = '',
  host,
}) {
  const h = host || collectHost()
  const heading = String(title || '').trim() || (sessionId ? `会话 ${String(sessionId).slice(0, 8)}` : '无会话')
  const ctxPct = contextUsage?.size ? pctOf(contextUsage.used, contextUsage.size) : null
  const memPct = h.mem?.total ? pctOf(h.mem.used, h.mem.total) : null
  const diskPct = h.disk?.total ? pctOf(h.disk.used, h.disk.total) : null
  const cpuPct = Number.isFinite(h.cpu?.pct) ? h.cpu.pct : 0

  const hot = (ctxPct ?? 0) >= 90 || (memPct ?? 0) >= 90 || (diskPct ?? 0) >= 90
  const template = busy ? 'blue' : hot ? 'orange' : 'turquoise'
  const tags = [
    {
      tag: 'text_tag',
      text: { tag: 'plain_text', content: busy ? '运行中' : '空闲' },
      color: busy ? 'blue' : 'green',
    },
  ]
  if (tier) {
    tags.push({
      tag: 'text_tag',
      text: { tag: 'plain_text', content: tier },
      color: 'neutral',
    })
  }

  const ctxValue = !sessionId
    ? '无会话'
    : ctxPct == null
      ? '暂不可测'
      : `${ctxPct}%`
  const ctxHint = contextUsage?.size
    ? `${formatTokensK(contextUsage.used)} / ${formatTokensK(contextUsage.size)}`
    : ''

  const modelHint = [model && model !== alias ? model : '', effort ? `强度 ${effort}` : ''].filter(Boolean).join(' · ')
  const footerBits = [
    sessionId ? `ID ${String(sessionId).slice(0, 8)}` : '',
    botCount > 1 ? `Bots ${botCount}` : '',
    `并发 ${running}/${maxConcurrent}${queued ? `（排队 ${queued}）` : ''}`,
    `活跃会话 ${sessionCount}`,
    `回收 ${idleMaxMin}m${idleMin !== null ? `（已闲 ${idleMin}m）` : ''}`,
    startedAt ? `启动 ${startedAt}` : '',
  ].filter(Boolean)

  const subtitle = [botName, h.hostname || ''].filter(Boolean).join(' · ')

  return card2({
    title: heading,
    subtitle,
    template,
    icon: { tag: 'standard_icon', token: 'diagnose_filled' },
    tags,
    widthMode: 'fill',
    elements: [
      md('**会话**', { text_size: 'heading' }),
      metricRow([
        { label: '模型', value: alias || model || '-', hint: modelHint, color: 'blue' },
        { label: '上下文', value: ctxValue, hint: ctxHint, color: toneOf(ctxPct) },
      ]),
      md('**主机**', { text_size: 'heading' }),
      metricRow([
        {
          label: '内存',
          value: memPct == null ? '不可读' : `${memPct}%`,
          hint: h.mem?.total ? `${formatBytes(h.mem.used)} / ${formatBytes(h.mem.total)}` : '',
          color: toneOf(memPct),
        },
        {
          label: '磁盘',
          value: diskPct == null ? '不可读' : `${diskPct}%`,
          hint: h.disk?.total ? `${formatBytes(h.disk.used)} / ${formatBytes(h.disk.total)}` : '',
          color: toneOf(diskPct),
        },
        {
          label: 'CPU',
          value: `${cpuPct}%`,
          hint: `${h.cpu?.n || 1} 核`,
          color: toneOf(cpuPct),
        },
      ], '4px 0 0 0'),
      { tag: 'hr' },
      md(`<font color='grey'>${footerBits.join(' · ')}</font>`),
    ],
  })
}

const PROGRESS_FILL = {
  green: '#2EA121',
  orange: '#FF8800',
  red: '#F54A45',
  neutral: '#3370FF',
}

const BUCKET_ORDER = { '5h': 0, weekly: 1 }

function orderedBuckets(buckets) {
  return [...(buckets || [])].sort(
    (a, b) => (BUCKET_ORDER[a.window] ?? 9) - (BUCKET_ORDER[b.window] ?? 9),
  )
}

function progressBarChart(fraction, tone) {
  const n = Number(fraction)
  const value = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0
  return {
    tag: 'chart',
    aspect_ratio: '16:9',
    height: '20px',
    preview: false,
    chart_spec: {
      type: 'linearProgress',
      data: [{ id: 'p', values: [{ name: 'quota', value }] }],
      direction: 'horizontal',
      xField: 'value',
      yField: 'name',
      seriesField: 'name',
      cornerRadius: 5,
      bandWidth: 10,
      padding: { top: 2, bottom: 2, left: 0, right: 0 },
      color: [PROGRESS_FILL[tone] || PROGRESS_FILL.neutral],
      progress: { style: { cornerRadius: 5 } },
      track: { style: { fill: '#E5E6EB', cornerRadius: 5 } },
      axes: [
        { orient: 'left', visible: false },
        { orient: 'bottom', visible: false, min: 0, max: 1 },
      ],
      legends: { visible: false },
      tooltip: { visible: false },
      animation: false,
      media: [],
    },
  }
}

function quotaBucketElements(b) {
  const label = b.window === '5h' ? '5 小时' : b.window === 'weekly' ? '周额度' : (b.name || '额度')
  const tone = remainToneOf(b.remaining)
  const fontColor = tone === 'neutral' ? 'grey' : tone
  const reset = fmtReset(b.reset)
  const rightText = reset ? `${reset} 恢复` : (Number(b.remaining) >= 0.9995 ? '满额' : '')

  return [
    {
      tag: 'column_set',
      flex_mode: 'bisect',
      horizontal_spacing: '8px',
      margin: '6px 0 0 0',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: [
            md(`**${label}** · <font color='${fontColor}'>**${fmtPct(b.remaining)}**</font>`),
          ],
        },
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: rightText
            ? [md(`<font color='grey'>${rightText}</font>`, { text_align: 'right' })]
            : [],
        },
      ],
    },
    progressBarChart(b.remaining, tone),
  ]
}

// /usage 2.0 配额卡（保留 agy usage --json 数据源，5h / 周额度用原生 linearProgress 进度条展示）
export function quotaCard({ quota, turnUsage, contextUsage, tier }) {
  const elements = []

  if (contextUsage?.size) {
    const pct = pctOf(contextUsage.used, contextUsage.size)
    elements.push(
      metricRow([
        {
          label: '上下文占用',
          value: `${pct}%`,
          hint: `${formatTokensK(contextUsage.used)} / ${formatTokensK(contextUsage.size)}`,
          color: toneOf(pct),
        },
        ...(turnUsage?.inputTokens
          ? [{
              label: '上一轮 Token',
              value: formatTokensK((turnUsage.inputTokens || 0) + (turnUsage.outputTokens || 0)),
              hint: `入 ${formatTokensK(turnUsage.inputTokens)} · 出 ${formatTokensK(turnUsage.outputTokens || 0)}${turnUsage.thoughtTokens ? ` · 思 ${formatTokensK(turnUsage.thoughtTokens)}` : ''}`,
              color: 'blue',
            }]
          : []),
      ], '0 0 8px 0'),
    )
    if (quota?.groups?.length) elements.push({ tag: 'hr' })
  }

  if (quota?.groups?.length) {
    quota.groups.forEach((g, idx) => {
      if (idx > 0) elements.push({ tag: 'hr' })
      elements.push(md(`**${g.name}**`, { text_size: 'heading' }))
      for (const b of orderedBuckets(g.buckets)) {
        elements.push(...quotaBucketElements(b))
      }
    })
  } else {
    elements.push(md('_取不到配额，`agy usage` 没返回数据（可能登录态失效）_'))
  }

  const tags = tier
    ? [{ tag: 'text_tag', text: { tag: 'plain_text', content: tier }, color: 'neutral' }]
    : []

  return card2({
    title: '用量',
    template: 'turquoise',
    tags,
    widthMode: 'fill',
    elements: elements.length ? elements : [md('_还没有用量数据_')],
  })
}

function parseAskOption(opt, i) {
  const obj = typeof opt === 'string' ? { value: opt, label: opt } : (opt || {})
  const rawLabel = String(obj.label || obj.title || obj.value || `选项 ${i + 1}`).trim()
  const value = String(obj.value ?? rawLabel)
  let description = obj.description ? String(obj.description).trim() : ''

  // 提取常见推荐标记（如 "(Recommended) ..." / "（推荐）..."），转成清爽标签
  let recommended = Boolean(obj.recommended)
  let clean = rawLabel
  const recPrefix = clean.match(/^(?:[（(]\s*(?:recommended|推荐)\s*[)）]|\[(?:recommended|推荐)\])\s*[:：\-—]?\s*/i)
  if (recPrefix) {
    recommended = true
    clean = clean.slice(recPrefix[0].length).trim()
  }
  const recSuffix = clean.match(/\s*(?:[（(]\s*(?:recommended|推荐)\s*[)）]|\[(?:recommended|推荐)\])$/i)
  if (recSuffix) {
    recommended = true
    clean = clean.slice(0, -recSuffix[0].length).trim()
  }

  // 若无独立 description 且文本含「标题：说明」/「标题 — 说明」分隔，自动拆分层次
  let title = clean || rawLabel
  if (!description) {
    const sep = title.match(/^([^：:\n]{2,28}?)(?:\s*[—–]\s+|\s+-\s+|：\s*)(.{4,})$/)
    if (sep) {
      title = sep[1].trim()
      description = sep[2].trim()
    }
  }

  return { n: i + 1, value, label: rawLabel, title, description, recommended }
}

function greyLines(text) {
  return String(text || '')
    .split('\n')
    .map((line) => (line.trim() ? `<font color='grey'>${line}</font>` : ''))
    .join('\n')
}

function askOptionMarkdown(o, { plainBadge = false } = {}) {
  const badge = o.recommended
    ? (plainBadge ? ` <font color='blue'>（推荐）</font>` : ` <text_tag color='blue'>推荐</text_tag>`)
    : ''
  const head = `**${o.n}. ${o.title}**${badge}`
  if (!o.description) return head
  return `${head}\n${greyLines(o.description)}`
}

function askContextBlock(context, { expanded = true, title = '背景说明', elementId = '' } = {}) {
  const text = String(context || '').trim()
  if (!text) return null
  if (expanded && text.length <= 600) {
    return {
      tag: 'column_set',
      flex_mode: 'none',
      background_style: 'grey',
      margin: '0 0 8px 0',
      columns: [{
        tag: 'column',
        width: 'weighted',
        weight: 1,
        padding: '8px 10px',
        vertical_align: 'top',
        elements: [
          md(`<font color='grey'>${title}</font>`),
          md(truncate(text, 2500)),
        ],
      }],
    }
  }
  const panel = {
    tag: 'collapsible_panel',
    expanded: Boolean(expanded),
    background_color: 'grey-50',
    border: { color: 'grey', corner_radius: '5px' },
    vertical_spacing: '4px',
    padding: '8px 10px',
    header: {
      title: { tag: 'markdown', content: `**${title}**` },
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    elements: [md(truncate(text, 2500))],
  }
  if (elementId) panel.element_id = elementId
  return panel
}

function askOptionRow(token, o, highlight) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    background_style: 'grey',
    horizontal_spacing: '8px',
    margin: '6px 0 0 0',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        padding: '8px 4px 8px 10px',
        elements: [md(askOptionMarkdown(o))],
      },
      {
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        padding: '8px 10px 8px 4px',
        elements: [callbackButton({
          id: eid('ao', token, o.n - 1),
          text: '选择',
          type: highlight ? 'primary' : 'default',
          value: { act: 'ask', token, op: 'pick', opt: o.value },
        })],
      },
    ],
  }
}

// 交互提问卡（Schema 2.0 宽卡：顶部内嵌发卡前正文 + 完整不截断选项行 + 独立选择按钮 + 自定义输入 + 取消）
export function askCard({
  id,
  header,
  question,
  detail,
  context = '',
  options = [],
  multiSelect = false,
  selectedValues = [],
}) {
  const token = String(id || '')
  const sid = safeId(token)
  const opts = (options || []).map((opt, i) => parseAskOption(opt, i))
  const hasRecommended = opts.some((o) => o.recommended)

  const elements = []
  const ctxEl = askContextBlock(context, {
    expanded: true,
    title: '背景说明',
    elementId: eid('actx', token),
  })
  if (ctxEl) {
    elements.push(ctxEl)
    elements.push({ tag: 'hr' })
  }

  elements.push(md(`**${String(question || '请选择')}**`, { text_size: 'heading' }))
  if (detail) elements.push(md(greyLines(detail)))

  if (multiSelect && opts.length) {
    // 多选不用 form 包裹 checker（避免双 form 冲突及未配 behaviors 的 checker 仅本地勾选不回传）：
    // 每个 checker 自带 callback 同步勾选态，「提交已选」为独立回调按钮。
    const pickedSet = new Set((selectedValues || []).map((v) => String(v)))
    for (let i = 0; i < opts.length; i++) {
      const o = opts[i]
      elements.push({
        tag: 'checker',
        element_id: eid('ack', token, i),
        name: `pick_${i}`,
        checked: pickedSet.has(o.value),
        overall_checkable: true,
        checked_style: { show_strikethrough: false, opacity: 1 },
        text: { tag: 'lark_md', content: askOptionMarkdown(o, { plainBadge: true }) },
        behaviors: [{ type: 'callback', value: { act: 'ask', token, op: 'toggle', opt: o.value } }],
      })
    }
    const pickedCount = opts.filter((o) => pickedSet.has(o.value)).length
    elements.push(callbackButton({
      id: eid('amb', token),
      text: pickedCount > 0 ? `提交已选 (${pickedCount})` : '提交已选',
      type: 'primary',
      value: { act: 'ask', token, op: 'multi' },
    }))
  } else if (opts.length) {
    for (const o of opts) {
      const highlight = hasRecommended ? o.recommended : o.n === 1
      elements.push(askOptionRow(token, o, highlight))
    }
  }

  elements.push({ tag: 'hr' })

  // 自定义回答表单：整卡至多保留这一个 form，提交按钮按 2.0 规范只设 form_action_type: 'submit'（不混写 behaviors）
  elements.push({
    tag: 'form',
    element_id: eid('acf', token),
    name: `ask_${sid}`,
    direction: 'vertical',
    elements: [
      {
        tag: 'input',
        element_id: eid('aci', token),
        name: 'answer',
        required: false,
        width: 'fill',
        input_type: 'multiline_text',
        rows: 1,
        auto_resize: true,
        max_length: 1000,
        placeholder: { tag: 'plain_text', content: opts.length ? '其他想法？填这里或直接打字回复…' : '填写回答后点「提交回答」，或直接打字回复…' },
      },
      {
        tag: 'button',
        element_id: eid('acs', token),
        type: opts.length ? 'default' : 'primary',
        name: 'submit',
        form_action_type: 'submit',
        text: { tag: 'plain_text', content: '提交回答' },
      },
    ],
  })

  const hintText = multiSelect && opts.length
    ? '勾选后点「提交已选」，也可填框或直接打字回复，先到的算数。'
    : opts.length
      ? '点右侧「选择」，或直接打字回复，先到的算数。'
      : '填框提交，或直接打字回复。'

  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    margin: '4px 0 0 0',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        elements: [md(`<font color='grey'>${hintText}</font>`, { text_size: 'notation' })],
      },
      {
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [callbackButton({
          id: eid('acan', token),
          text: '取消提问',
          type: 'default',
          value: { act: 'ask', token, op: 'cancel' },
        })],
      },
    ],
  })

  const modeTag = multiSelect && opts.length
    ? { tag: 'text_tag', text: { tag: 'plain_text', content: '多选' }, color: 'purple' }
    : opts.length
      ? { tag: 'text_tag', text: { tag: 'plain_text', content: '单选' }, color: 'blue' }
      : { tag: 'text_tag', text: { tag: 'plain_text', content: '自由回答' }, color: 'neutral' }

  return card2({
    title: header || '需要你确认',
    template: 'indigo',
    tags: [modeTag],
    widthMode: 'fill',
    elements,
  })
}

// 提问定格结果卡（收卡后完整保留全部选项与折叠背景说明，已选高亮、未选灰字可回看）
export function askResultCard({
  id = '',
  header = '',
  question = '',
  detail = '',
  context = '',
  options = [],
  status = 'selected', // 'selected' | 'custom' | 'cancel' | 'timeout'
  statusTitle = '',
  selectedValues = [],
  selectedLabels = [],
  custom = '',
} = {}) {
  const opts = (options || []).map((opt, i) => parseAskOption(opt, i))
  const pickedSet = new Set((selectedValues || []).map((v) => String(v)))
  const isDone = status === 'selected' || status === 'custom'
  const template = isDone ? 'green' : 'grey'
  const badgeText = status === 'selected'
    ? '已选择'
    : status === 'custom'
      ? '已回答'
      : status === 'timeout'
        ? '已超时'
        : (statusTitle || '已取消')

  const elements = [
    md(`**${String(question || '提问')}**`, { text_size: 'heading' }),
  ]
  if (detail) elements.push(md(greyLines(detail)))

  if (status === 'custom') {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      background_style: 'grey',
      margin: '6px 0 0 0',
      columns: [{
        tag: 'column',
        width: 'weighted',
        weight: 1,
        padding: '8px 10px',
        elements: [md(`<font color='green'>**自定义回答**</font>\n${truncate(custom, 2000)}`)],
      }],
    })
  } else if (status === 'selected') {
    const allMatched = opts.length > 0 && selectedValues.length > 0 && selectedValues.every((v) => opts.some((o) => o.value === String(v)))
    if (!allMatched) {
      const chosen = selectedLabels.length ? selectedLabels.join('、') : '（空）'
      elements.push(md(`<font color='green'>**已选：**</font>**${chosen}**`))
    }
  } else {
    elements.push(md(greyLines(statusTitle || (status === 'timeout' ? '超时未作答，已自动取消。' : '本次提问已取消。'))))
  }

  if (opts.length) {
    const lines = opts.map((o) => {
      const hit = status === 'selected' && pickedSet.has(o.value)
      if (hit) {
        const desc = o.description ? `\n　${greyLines(o.description)}` : ''
        return `<font color='green'>●</font> **${o.n}. ${o.title}** <text_tag color='green'>已选</text_tag>${desc}`
      }
      const desc = o.description ? `　${o.description.replace(/\n+/g, ' ')}` : ''
      return `<font color='grey'>○ ${o.n}. ${o.title}${desc}</font>`
    })
    if (status !== 'selected' || !opts.length) elements.push({ tag: 'hr' })
    elements.push(md(lines.join('\n')))
  }

  const ctxEl = askContextBlock(context, {
    expanded: false,
    title: '查看提问背景说明',
    elementId: id ? eid('arctx', id) : '',
  })
  if (ctxEl) elements.push(ctxEl)

  return card2({
    title: header || (isDone ? badgeText : (statusTitle || badgeText)),
    template,
    tags: [{
      tag: 'text_tag',
      text: { tag: 'plain_text', content: badgeText.slice(0, 12) },
      color: isDone ? 'green' : 'neutral',
    }],
    widthMode: 'fill',
    elements,
  })
}
