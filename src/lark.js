// 飞书接入层：WS 长连接收消息，卡片发送与节流改写，附件收发。
// 与同机其他飞书应用隔离：独立 appId、独立进程、独立日志。
import { createReadStream, existsSync, statSync, unlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import * as lark from '@larksuiteoapi/node-sdk'

const EDIT_RATE_CODE = 230429
const EDIT_RETRY_DELAYS = [500, 1200]
const TEXT_LIMIT = 18000
const FALLBACK_LIMIT = 12000
const MAX_FILE_BYTES = 25 * 1024 * 1024
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp'])
const AUDIO_EXTS = new Set(['.mp3', '.opus', '.wav', '.ogg', '.m4a', '.aac'])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function expandPath(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s === '~') return homedir()
  if (s.startsWith('~/')) return resolve(homedir(), s.slice(2))
  return resolve(s)
}

const REPLY_TEXT_LIMIT = 600
const MSG_CACHE_LIMIT = 500

function postLang(post) {
  if (!post || typeof post !== 'object') return {}
  if (Array.isArray(post.content) || Array.isArray(post.content_v2) || post.title) return post
  const lang = post.zh_cn ?? post.en_us ?? post.ja_jp ?? Object.values(post).find((v) => v && typeof v === 'object')
  return lang && typeof lang === 'object' ? lang : post
}

// 富文本消息拍平：兼容多语言包裹结构，同时抽出图片 key 与附带文件（顶层 files 及正文 file/media 节点）
export function flattenPost(content) {
  const raw = content && typeof content === 'object' ? content : {}
  const lang = postLang(raw)
  const lines = []
  const images = []
  const files = []
  const seenImages = new Set()
  const seenFiles = new Set()

  const addImage = (key) => {
    if (!key || seenImages.has(key)) return
    seenImages.add(key)
    images.push(key)
  }
  const addFile = (fileKey, name) => {
    if (!fileKey || seenFiles.has(fileKey)) return
    seenFiles.add(fileKey)
    files.push({ fileKey, name: name || '' })
  }

  for (const f of raw.files ?? lang.files ?? []) {
    if (f?.is_folder) continue
    addFile(f?.file_key, f?.file_name)
  }

  if (lang.title) lines.push(String(lang.title))
  const paragraphs = lang.content ?? raw.content ?? lang.content_v2 ?? raw.content_v2 ?? []
  for (const para of Array.isArray(paragraphs) ? paragraphs : []) {
    if (!Array.isArray(para)) continue
    const parts = []
    for (const node of para) {
      if (!node || typeof node !== 'object') continue
      if (node.tag === 'text') parts.push(node.text || '')
      else if (node.tag === 'a') parts.push(`${node.text || ''} ${node.href || ''}`.trim())
      else if (node.tag === 'at') parts.push(`@${node.user_name || node.user_id || ''}`)
      else if (node.tag === 'img') addImage(node.image_key)
      else if (node.tag === 'file' || node.tag === 'media') addFile(node.file_key, node.file_name)
      else if (node.tag === 'emotion') parts.push(node.emoji_type || '')
    }
    const line = parts.join('').trim()
    if (line) lines.push(line)
  }
  return { text: lines.join('\n'), images, files }
}

function collectCardText(node, out) {
  if (!node || out.length >= 40) return
  if (typeof node === 'string') {
    const s = node.trim()
    if (s) out.push(s)
    return
  }
  if (Array.isArray(node)) {
    for (const item of node) collectCardText(item, out)
    return
  }
  if (typeof node !== 'object') return
  if (typeof node.content === 'string' && (node.tag === 'markdown' || node.tag === 'plain_text' || node.tag === 'lark_md')) {
    const s = node.content.trim()
    if (s) out.push(s)
  }
  if (node.header?.title?.content) out.push(String(node.header.title.content).trim())
  if (node.text && typeof node.text === 'object') collectCardText(node.text, out)
  if (node.body?.elements) collectCardText(node.body.elements, out)
  if (node.elements) collectCardText(node.elements, out)
  if (node.columns) collectCardText(node.columns, out)
  if (node.rows && Array.isArray(node.rows)) {
    for (const row of node.rows.slice(0, 6)) {
      if (row && typeof row === 'object') {
        const vals = Object.values(row).map((v) => String(v ?? '').trim()).filter(Boolean)
        if (vals.length) out.push(vals.join(' | '))
      }
    }
  }
}

function clipReply(text, limit = REPLY_TEXT_LIMIT) {
  const s = String(text || '').replace(/\n{3,}/g, '\n\n').trim()
  if (!s) return ''
  return s.length <= limit ? s : `${s.slice(0, limit)}…`
}

// 从飞书 im.message.get 返回的消息体中提取被引用消息的纯文本摘要
export function extractReplyText(msg) {
  if (!msg || typeof msg !== 'object') return ''
  const msgType = msg.msg_type || msg.message_type || ''
  const raw = msg.body?.content ?? msg.content ?? ''
  let parsed = raw
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw) } catch { parsed = raw }
  }
  if (msgType === 'text') {
    return clipReply(typeof parsed === 'object' ? parsed?.text : parsed)
  }
  if (msgType === 'post') {
    const flat = flattenPost(parsed)
    return clipReply(flat.text || (flat.images.length ? '[图片]' : ''))
  }
  if (msgType === 'interactive') {
    if (typeof parsed === 'string') return clipReply(parsed)
    const parts = []
    if (parsed?.title) parts.push(String(parsed.title))
    if (Array.isArray(parsed?.elements)) {
      // 飞书 im.message.get 对卡片常返回拍平后的 [[{tag:'text'|'a', text:...}]] 结构
      for (const line of parsed.elements) {
        if (Array.isArray(line)) {
          const joined = line.map((n) => n?.text || n?.content || '').join('').trim()
          if (joined) parts.push(joined)
        } else {
          collectCardText(line, parts)
        }
      }
    } else {
      collectCardText(parsed, parts)
    }
    return clipReply(parts.join('\n'))
  }
  if (msgType === 'image') return '[图片]'
  if (msgType === 'audio') return '[语音]'
  if (msgType === 'file') return `[文件 ${parsed?.file_name || ''}]`.trim()
  if (msgType === 'media' || msgType === 'video') return `[视频 ${parsed?.file_name || ''}]`.trim()
  return ''
}

// ── 飞书卡片 JSON 2.0 构造工具 ───────────────────────────────────────────

// 工具折叠面板：浅灰底默认收起，把工具区视觉压到正文后面。
// 飞书 2.0 无字重开关，标题加粗靠 markdown。
export function toolPanel({ label = '', lines = [], element_id = 'tool_panel' } = {}) {
  const panel = {
    tag: 'collapsible_panel',
    expanded: false,
    background_color: 'grey-50',
    border: { color: 'grey', corner_radius: '5px' },
    vertical_spacing: '4px',
    padding: '8px 8px 8px 8px',
    header: {
      title: { tag: 'markdown', content: `**${label}**` },
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    elements: lines.map((line) => ({ tag: 'markdown', content: line })),
  }
  if (element_id) panel.element_id = element_id
  return panel
}

export function toolLabel(label, suffix) {
  return [label, suffix].filter(Boolean).join(' · ')
}

// 进度折叠卡：不写 header（2.0 下留空 header 会出现空色带）。
export function progressCard({ title = '', text = '', lines = [], status = '', suffix = '', label = '' } = {}) {
  const elements = []
  if (text) elements.push({ tag: 'markdown', content: text })
  if (lines.length > 0) {
    elements.push(toolPanel({ label: toolLabel(label || `Done (${lines.length})`, suffix), lines }))
  }
  if (status) elements.push({ tag: 'markdown', content: status })
  const card = {
    schema: '2.0',
    config: { update_multi: true },
    body: { elements },
  }
  if (title) card.header = { title: { tag: 'plain_text', content: title }, template: 'blue' }
  return card
}

export function parseMarkdownTable(markdown) {
  const lines = String(markdown || '').trim().split('\n')
  if (lines.length < 2) return null
  const firstLine = lines[0].trim()
  const secondLine = lines[1].trim()
  if (!firstLine.startsWith('|') || !firstLine.endsWith('|')) return null
  if (!/^\|[\s\-|:]+\|$/.test(secondLine)) return null
  const headers = firstLine.split('|').slice(1, -1).map((h) => h.trim())
  if (!headers.length) return null
  const columns = headers.map((name, idx) => ({ name: `col_${idx}`, display_name: name || `列${idx + 1}` }))
  const rows = []
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line.startsWith('|') || !line.endsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((c) => c.trim())
    const row = {}
    for (let idx = 0; idx < columns.length; idx++) {
      row[columns[idx].name] = cells[idx] ?? ''
    }
    rows.push(row)
  }
  return { columns, rows }
}

// Markdown → 飞书 2.0 卡片：原生表格、合并列表、标题字号、代码块、分割线。
// title 为空时不写 header，避免 2.0 渲染空色带；终局再由 finalReplyCard/finalizeCard 挂绿头。
export function markdownToFeishuCard(title, markdown) {
  const lines = String(markdown ?? '').split('\n')
  const elements = []
  let inCodeBlock = false
  let codeContent = ''
  let pendingLanguage = 'text'
  const headingToSize = { '#': 'large', '##': 'medium', '###': 'small' }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!inCodeBlock && trimmed.startsWith('|') && trimmed.includes('|')) {
      const tableLines = []
      let j = i
      while (j < lines.length && lines[j].trim().startsWith('|')) {
        tableLines.push(lines[j].trim())
        j++
      }
      if (tableLines.length >= 2) {
        const table = parseMarkdownTable(tableLines.join('\n'))
        if (table && table.rows.length > 0) {
          elements.push({
            tag: 'table',
            page_size: Math.min(table.rows.length, 10) || 1,
            row_height: 'low',
            header_style: {
              text_align: 'left',
              text_size: 'normal',
              background_style: 'grey',
              bold: true,
              lines: 1,
            },
            columns: table.columns.map((col) => ({
              name: col.name,
              display_name: col.display_name,
              data_type: 'text',
              horizontal_align: 'left',
              width: 'auto',
            })),
            rows: table.rows,
          })
          i = j - 1
          continue
        }
      }
    }

    if (line.startsWith('```')) {
      if (inCodeBlock) {
        const lang = pendingLanguage.toUpperCase() || 'text'
        elements.push({ tag: 'markdown', content: '```' + lang + '\n' + codeContent.trim() + '\n```' })
        codeContent = ''
        pendingLanguage = 'text'
        inCodeBlock = false
      } else {
        inCodeBlock = true
        const langMatch = line.match(/^```(\S*)/)
        if (langMatch) pendingLanguage = langMatch[1] || 'text'
      }
      continue
    }

    if (inCodeBlock) {
      codeContent += line + '\n'
      continue
    }

    if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
      elements.push({ tag: 'hr' })
      continue
    }

    if (trimmed === '') continue

    const headingMatch = line.match(/^(#{1,3})\s+(.*)/)
    if (headingMatch) {
      const size = headingToSize[headingMatch[1]] || 'normal'
      elements.push({ tag: 'markdown', content: headingMatch[2], text_size: size })
      continue
    }

    const ulMatch = line.match(/^[-*+]\s+(.*)/)
    if (ulMatch) {
      const items = []
      let k = i
      for (; k < lines.length; k++) {
        const m = lines[k].match(/^[-*+]\s+(.*)/)
        if (!m) break
        items.push('- ' + m[1])
      }
      elements.push({ tag: 'markdown', content: items.join('\n') })
      i = k - 1
      continue
    }

    const olMatch = line.match(/^\d+\.\s+(.*)/)
    if (olMatch) {
      const items = []
      let k = i
      for (; k < lines.length; k++) {
        const m = lines[k].match(/^(\d+)\.\s+(.*)/)
        if (!m) break
        items.push(`${m[1]}. ${m[2]}`)
      }
      elements.push({ tag: 'markdown', content: items.join('\n') })
      i = k - 1
      continue
    }

    elements.push({ tag: 'markdown', content: line })
  }

  if (inCodeBlock) {
    const lang = pendingLanguage.toUpperCase() || 'text'
    elements.push({ tag: 'markdown', content: '```' + lang + '\n' + codeContent.trim() + '\n```' })
  }

  if (elements.length === 0) {
    elements.push({ tag: 'markdown', content: String(markdown || ' ') })
  }

  const card = {
    schema: '2.0',
    config: { update_multi: true },
    body: { elements },
  }
  if (title) {
    card.header = {
      title: { tag: 'plain_text', content: title },
      template: 'blue',
    }
  }
  return card
}

export function finalReplyCard(alias, markdown) {
  const card = markdownToFeishuCard('', markdown)
  return {
    ...card,
    header: {
      title: { tag: 'plain_text', content: alias ? `Done · ${alias}` : 'Done' },
      template: 'green',
    },
  }
}

export function proseCard(alias, markdown, { done = false } = {}) {
  return done ? finalReplyCard(alias, markdown) : markdownToFeishuCard('', markdown)
}

// 降级卡：当 2.0 复杂卡（含原生 table 等）被飞书拒收时，退化成极简单 markdown 1.0 卡保证消息必达
export function fallbackMarkdownCard(title, markdown, template = 'blue') {
  const raw = String(markdown ?? '')
  const body = raw.length <= FALLBACK_LIMIT
    ? raw
    : `${raw.slice(0, FALLBACK_LIMIT)}\n\n…（已截断，原文 ${raw.length} 字）`
  const card = {
    config: { wide_screen_mode: true, update_multi: true },
    elements: [{ tag: 'markdown', content: body || ' ' }],
  }
  if (title) {
    card.header = { title: { tag: 'plain_text', content: title }, template }
  }
  return card
}

export function splitText(text, limit = TEXT_LIMIT) {
  const s = String(text ?? '')
  if (s.length <= limit) return [s]
  const out = []
  for (let i = 0; i < s.length; i += limit) out.push(s.slice(i, i + limit))
  return out
}

export class LarkBridge {
  #client
  #ws = null
  #botOpenId = ''
  #botName = ''
  #seen = new Set()
  #msgText = new Map()

  constructor({ appId, appSecret, domain, client } = {}) {
    if (!client && (!appId || !appSecret)) throw new Error('缺少 FEISHU_APP_ID / FEISHU_APP_SECRET')
    this.appId = appId || ''
    this.#client = client || new lark.Client({
      appId,
      appSecret,
      appType: lark.AppType.SelfBuild,
      ...(domain ? { domain } : {}),
    })
    this.domain = domain
    this.appSecret = appSecret || ''
  }

  get botOpenId() {
    return this.#botOpenId
  }

  get botName() {
    return this.#botName
  }

  async fetchBotInfo() {
    try {
      const resp = await this.#client.request({ method: 'GET', url: '/open-apis/bot/v3/info/', data: {} })
      this.#botOpenId = resp?.bot?.open_id ?? ''
      this.#botName = resp?.bot?.app_name ?? ''
      return resp?.bot ?? null
    } catch (err) {
      process.stderr.write(`[lark] bot info 失败: ${err?.message || err}\n`)
      return null
    }
  }

  // 收到消息先加个表情，让主人知道已读
  async react(messageId, emoji = 'OnIt') {
    if (!messageId) return
    try {
      await this.#client.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emoji } },
      })
    } catch {}
  }

  toolPanel(opts) {
    return toolPanel(opts)
  }

  toolLabel(label, suffix) {
    return toolLabel(label, suffix)
  }

  progressCard(opts) {
    return progressCard(opts)
  }

  proseCard(alias, markdown, opts) {
    return proseCard(alias, markdown, opts)
  }

  async sendCard(chatId, card) {
    if (!chatId) return ''
    try {
      const resp = await this.#client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      })
      const id = resp?.data?.message_id ?? resp?.message_id ?? ''
      this.#noteSeen(id)
      const summary = extractReplyText({ msg_type: 'interactive', content: card })
      if (summary) this.#noteText(id, summary)
      return id
    } catch (err) {
      const data = err?.response?.data
      const elements = card?.body?.elements?.length ?? card?.elements?.length ?? -1
      process.stderr.write(
        `[lark] sendCard 失败 chat=${chatId} elements=${elements} code=${data?.code ?? ''} msg=${data?.msg ?? err?.message ?? err}\n`,
      )
      throw err
    }
  }

  async editCard(messageId, card) {
    if (!messageId) return false
    const content = JSON.stringify(card)
    let lastErr
    for (let attempt = 0; attempt <= EDIT_RETRY_DELAYS.length; attempt++) {
      const retryable = attempt < EDIT_RETRY_DELAYS.length
      try {
        const resp = await this.#client.im.message.patch({
          path: { message_id: messageId },
          data: { content },
        })
        if (resp?.code && resp.code !== 0) {
          if (resp.code === EDIT_RATE_CODE && retryable) {
            await sleep(EDIT_RETRY_DELAYS[attempt])
            continue
          }
          process.stderr.write(`[lark] editCard 拒收 msg=${messageId}: ${JSON.stringify(resp).slice(0, 300)}\n`)
          return false
        }
        return true
      } catch (err) {
        lastErr = err
        const data = err?.response?.data
        const code = err?.code ?? data?.code
        if (code === EDIT_RATE_CODE && retryable) {
          await sleep(EDIT_RETRY_DELAYS[attempt])
          continue
        }
        const elements = card?.body?.elements?.length ?? card?.elements?.length ?? -1
        process.stderr.write(
          `[lark] editCard 失败 msg=${messageId} elements=${elements} code=${code ?? ''} msg=${data?.msg ?? err?.message ?? err}\n`,
        )
        break
      }
    }
    if (lastErr && !lastErr?.response?.data) {
      process.stderr.write(`[lark] 卡片改写失败: ${lastErr?.message || lastErr}\n`)
    }
    return false
  }

  // 发送无抬头 2.0 正文卡（超 18000 字自动分段；2.0 拒收时自动降级纯 markdown 卡重发，确保回复必达）
  async sendTextCard(chatId, text) {
    const body = String(text ?? '')
    if (!chatId || !body.trim()) return ''
    const chunks = splitText(body, TEXT_LIMIT)
    let lastId = ''
    for (const chunk of chunks) {
      try {
        lastId = await this.sendCard(chatId, markdownToFeishuCard('', chunk))
      } catch {
        try {
          lastId = await this.sendCard(chatId, fallbackMarkdownCard('', chunk))
        } catch {
          lastId = await this.sendText(chatId, chunk.slice(0, FALLBACK_LIMIT))
        }
      }
    }
    return lastId
  }

  // 发送独立绿头终局卡（超长分段时仅末段挂绿头 Done · 别名，带降级兜底）
  async sendFinal(chatId, text, alias) {
    const body = String(text ?? '')
    if (!chatId || !body.trim()) return ''
    const chunks = splitText(body, TEXT_LIMIT)
    const doneTitle = alias ? `Done · ${alias}` : 'Done'
    let lastId = ''
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1
      const card = isLast ? finalReplyCard(alias, chunks[i]) : markdownToFeishuCard('', chunks[i])
      try {
        lastId = await this.sendCard(chatId, card)
      } catch {
        const fb = isLast
          ? fallbackMarkdownCard(doneTitle, chunks[i], 'green')
          : fallbackMarkdownCard('', chunks[i])
        try {
          lastId = await this.sendCard(chatId, fb)
        } catch {
          lastId = await this.sendText(chatId, chunks[i].slice(0, FALLBACK_LIMIT))
        }
      }
    }
    return lastId
  }

  // 原地把已发出的正文卡升成绿头 Done 卡（不补发新消息）
  async finalizeCard(messageId, text, alias) {
    if (!messageId) return false
    const chunks = splitText(String(text ?? ''), TEXT_LIMIT)
    const body = chunks[chunks.length - 1] ?? String(text ?? '')
    const ok = await this.editCard(messageId, finalReplyCard(alias, body))
    if (ok) return true
    const doneTitle = alias ? `Done · ${alias}` : 'Done'
    return this.editCard(messageId, fallbackMarkdownCard(doneTitle, body, 'green'))
  }

  async sendText(chatId, text) {
    const resp = await this.#client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) },
    })
    const id = resp?.data?.message_id ?? resp?.message_id ?? ''
    this.#noteSeen(id)
    this.#noteText(id, text)
    return id
  }

  // 应用内加急提醒：先发一条文本消息，再对其调用 urgentApp；失败不抛异常
  async buzz(chatId, openId, text) {
    const body = String(text ?? '').trim()
    if (!chatId || !openId) return { ok: false, reason: '缺少 chatId 或用户 open_id' }
    if (!body) return { ok: false, reason: '提醒内容不能为空' }
    let messageId = ''
    try {
      messageId = await this.sendText(chatId, body)
    } catch (err) {
      const data = err?.response?.data
      return { ok: false, reason: `发消息失败: ${data?.code || ''} ${data?.msg || err?.message || err}`.trim() }
    }
    if (!messageId) return { ok: false, reason: '未返回 message_id' }
    try {
      const resp = await this.#client.im.message.urgentApp({
        path: { message_id: messageId },
        params: { user_id_type: 'open_id' },
        data: { user_id_list: [openId] },
      })
      if (resp?.code && resp.code !== 0) {
        return { ok: false, reason: `加急被拒: ${resp.code} ${resp.msg || ''}`.trim(), messageId }
      }
      const invalid = resp?.data?.invalid_user_id_list ?? []
      if (invalid.length > 0) return { ok: false, reason: `无效收件人: ${invalid.join(',')}`, messageId }
      return { ok: true, messageId }
    } catch (err) {
      const data = err?.response?.data
      return { ok: false, reason: `加急失败: ${data?.code || ''} ${data?.msg || err?.message || err}`.trim(), messageId }
    }
  }

  // 查询被引用消息的文本摘要：优先命中本地缓存，未命中再调一次 im.message.get，失败静默降级
  async getMessageText(messageId) {
    const id = String(messageId || '').trim()
    if (!id) return ''
    if (this.#msgText.has(id)) return this.#msgText.get(id)
    try {
      const resp = await this.#client.im.message.get({ path: { message_id: id } })
      const item = resp?.data?.items?.[0] ?? resp?.items?.[0] ?? null
      const summary = extractReplyText(item)
      if (summary) this.#noteText(id, summary)
      return summary
    } catch (err) {
      process.stderr.write(`[lark] 读取引用消息失败 msg=${id}: ${err?.message || err}\n`)
      return ''
    }
  }

  #noteSeen(id) {
    if (!id) return
    this.#seen.add(id)
    if (this.#seen.size > 2000) this.#seen.delete(this.#seen.values().next().value)
  }

  #noteText(id, text) {
    if (!id) return
    const clipped = clipReply(text)
    if (!clipped) return
    this.#msgText.set(id, clipped)
    if (this.#msgText.size > MSG_CACHE_LIMIT) {
      this.#msgText.delete(this.#msgText.keys().next().value)
    }
  }

  // 发送本地文件/图片/语音到指定飞书会话。
  // 图片 ≤10MB 走图片消息（大图自动退化为普通文件），voice=true 且是音频时转 opus 发语音并可选补发文字。
  async sendFile(chatId, rawPath, opts = {}) {
    if (!chatId) throw new Error('缺少目标会话 chatId')
    const filePath = expandPath(rawPath)
    if (!filePath || !existsSync(filePath)) throw new Error(`文件不存在: ${filePath || rawPath}`)
    const st = statSync(filePath)
    if (!st.isFile()) throw new Error(`不是普通文件: ${filePath}`)
    if (st.size === 0) throw new Error(`文件为空，飞书不支持上传空文件: ${basename(filePath)}`)
    if (st.size > MAX_FILE_BYTES) {
      throw new Error(`文件太大: ${(st.size / 1024 / 1024).toFixed(1)}MB，上限 25MB`)
    }

    const voice = Boolean(opts.voice)
    const caption = String(opts.text || '').trim()
    const fileName = basename(filePath)
    const ext = extname(filePath).toLowerCase()

    if (voice && AUDIO_EXTS.has(ext)) {
      let uploadPath = filePath
      let tempOpus = ''
      if (ext !== '.opus') {
        tempOpus = join(tmpdir(), `agy-voice-${randomUUID()}.opus`)
        try {
          execFileSync('ffmpeg', ['-y', '-i', filePath, '-c:a', 'libopus', '-b:a', '32k', tempOpus], {
            timeout: 30000,
            stdio: 'ignore',
          })
          uploadPath = tempOpus
        } catch (err) {
          process.stderr.write(`[lark] ffmpeg 转 opus 失败: ${err?.message || err}\n`)
          try { unlinkSync(tempOpus) } catch {}
          tempOpus = ''
        }
      }
      try {
        const fileResp = await this.#client.im.file.create({
          data: {
            file_type: 'opus',
            file_name: basename(uploadPath),
            file: createReadStream(uploadPath),
          },
        })
        const fileKey = fileResp?.file_key ?? fileResp?.data?.file_key
        if (!fileKey) throw new Error('语音上传失败')
        const msgResp = await this.#client.im.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: chatId,
            msg_type: 'audio',
            content: JSON.stringify({ file_key: fileKey }),
          },
        })
        this.#noteSeen(msgResp?.data?.message_id ?? msgResp?.message_id)
      } finally {
        if (tempOpus) {
          try { unlinkSync(tempOpus) } catch {}
        }
      }
      if (caption) {
        try {
          await this.sendText(chatId, caption)
        } catch (err) {
          process.stderr.write(`[lark] 语音文字补发失败: ${err?.message || err}\n`)
        }
      }
      return caption ? `语音已发送并附文字 (${fileName})` : `语音已发送 (${fileName})`
    }

    if (IMAGE_EXTS.has(ext) && st.size <= MAX_IMAGE_BYTES) {
      const imgResp = await this.#client.im.image.create({
        data: {
          image_type: 'message',
          image: createReadStream(filePath),
        },
      })
      const imageKey = imgResp?.image_key ?? imgResp?.data?.image_key
      if (!imageKey) throw new Error('图片上传失败')
      const msgResp = await this.#client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'image',
          content: JSON.stringify({ image_key: imageKey }),
        },
      })
      this.#noteSeen(msgResp?.data?.message_id ?? msgResp?.message_id)
      return `图片已发送 (${fileName})`
    }

    const fileResp = await this.#client.im.file.create({
      data: {
        file_type: 'stream',
        file_name: fileName,
        file: createReadStream(filePath),
      },
    })
    const fileKey = fileResp?.file_key ?? fileResp?.data?.file_key
    if (!fileKey) throw new Error('文件上传失败')
    const msgResp = await this.#client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'file',
        content: JSON.stringify({ file_key: fileKey }),
      },
    })
    this.#noteSeen(msgResp?.data?.message_id ?? msgResp?.message_id)
    return `文件已发送 (${fileName})`
  }

  // 下载消息里的资源（图片/文件/语音）到本地。type 取 image 或 file。
  // 飞书语音消息的资源类型也是 file。
  async downloadResource(messageId, fileKey, type, destPath) {
    const resp = await this.#client.im.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type },
    })
    if (!resp?.writeFile) throw new Error('资源下载未返回文件流')
    await resp.writeFile(destPath)
    return destPath
  }

  // WS 长连接：同一 appId 多实例会抢事件，所以必须独立 appId
  start({ onMessage, onCardAction, onReconnecting, onError } = {}) {
    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.message_read_v1': async () => {},
      'im.message.reaction.created_v1': async () => {},
      'card.action.trigger': async (data) => {
        try {
          return await onCardAction?.(data)
        } catch (err) {
          process.stderr.write(`[lark] 卡片回调失败: ${err?.message || err}\n`)
        }
      },
      'im.message.receive_v1': async (data) => {
        try {
          const event = data.event ?? data
          const sender = event.sender
          const message = event.message
          if (!sender || !message) return
          const senderId = sender.sender_id?.open_id ?? ''
          if (!senderId) return
          if (this.#botOpenId && senderId === this.#botOpenId) return
          if (message.message_id && this.#seen.has(message.message_id)) return
          this.#noteSeen(message.message_id)
          const messageType = message.message_type ?? 'text'
          let content = {}
          try {
            content = JSON.parse(message.content ?? '{}')
          } catch {}
          // 图文混排（post）把正文拍平成纯文本，图片与文件单独收出来
          let text = ''
          let extraImages = []
          let extraFiles = []
          if (messageType === 'text') {
            text = content.text ?? ''
          } else if (messageType === 'post') {
            const flat = flattenPost(content)
            text = flat.text
            extraImages = flat.images
            extraFiles = flat.files
          }
          if (text) this.#noteText(message.message_id, text)
          await onMessage?.({
            senderId,
            chatId: message.chat_id,
            chatType: message.chat_type ?? 'p2p',
            messageId: message.message_id,
            parentId: message.parent_id || '',
            messageType,
            text,
            content,
            extraImages,
            extraFiles,
            mentions: message.mentions ?? [],
          })
        } catch (err) {
          process.stderr.write(`[lark] 入站处理失败: ${err?.message || err}\n`)
        }
      },
    })

    this.#ws = new lark.WSClient({
      appId: this.appId,
      appSecret: this.appSecret,
      loggerLevel: lark.LoggerLevel.error,
      ...(this.domain ? { domain: this.domain } : {}),
      onReconnecting: () => onReconnecting?.(),
      onReconnected: () => {},
      onError: (err) => onError?.(err),
    })

    return this.#ws.start({ eventDispatcher: dispatcher })
  }

  stop() {
    try {
      this.#ws?.stop?.()
    } catch {}
  }
}
