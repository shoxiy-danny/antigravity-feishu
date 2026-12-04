// ACP elicitation/create（表单模式）→ 飞书 2.0 交互提问卡片。
// 支持 agy 内置 ask_question（单选 oneOf / 多选 items.anyOf + 配对 _other 自定义回答）
// 以及通用 ACP 表单 schema（enum / boolean / string / number / integer），支持点选、表单提交与直接打字回复。
import { randomUUID } from 'node:crypto'
import { askCard, askResultCard, checkedPicks, formField } from './cards.js'

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_WAIT_BUZZ_MS = 2 * 60 * 1000

function isGenericCountMessage(msg) {
  return /^The agent has \d+ questions?\.?$/i.test(String(msg || '').trim())
}

function normalizeChoiceList(rawList, enumNames) {
  if (!Array.isArray(rawList)) return []
  return rawList
    .map((item, idx) => {
      if (item && typeof item === 'object') {
        const value = item.const !== undefined ? String(item.const) : String(item.value ?? item.title ?? '')
        const label = String(item.title || item.label || value).trim()
        const description = item.description ? String(item.description).trim() : ''
        if (!value && !label) return null
        return { value: value || label, label: label || value, description }
      }
      const value = String(item ?? '')
      const label = String((Array.isArray(enumNames) && enumNames[idx]) || value).trim()
      if (!value && !label) return null
      return { value: value || label, label: label || value, description: '' }
    })
    .filter(Boolean)
}

// 将 ACP elicitation/create 参数解析为待逐题展示的问题列表
export function parseElicitationQuestions(params = {}) {
  const schema = params?.requestedSchema || {}
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : [])
  const keys = Object.keys(props)
  const rawMessage = String(params?.message || '').trim()
  const usableMessage = rawMessage && !isGenericCountMessage(rawMessage) ? rawMessage : ''

  if (!keys.length) {
    return [{
      key: 'answer',
      otherKey: null,
      type: 'string',
      question: usableMessage || '请填写回答',
      detail: '',
      options: [],
      multiSelect: false,
      required: false,
    }]
  }

  // 识别配对的 `<key>_other` 自由回答字段（agy ask_question 标准形态）
  const pairedOtherKeys = new Set()
  for (const key of keys) {
    const otherKey = `${key}_other`
    if (
      Object.prototype.hasOwnProperty.call(props, otherKey)
      && (props[otherKey]?.type === 'string' || !props[otherKey]?.type)
      && !props[otherKey]?.oneOf
      && !props[otherKey]?.enum
    ) {
      pairedOtherKeys.add(otherKey)
    }
  }

  const questions = []
  for (const key of keys) {
    if (pairedOtherKeys.has(key)) continue
    const prop = props[key] || {}
    const otherKey = pairedOtherKeys.has(`${key}_other`) ? `${key}_other` : null
    const propType = prop.type || (prop.items ? 'array' : 'string')

    let options = []
    let multiSelect = false

    if (propType === 'array') {
      multiSelect = true
      const items = prop.items || {}
      options = normalizeChoiceList(items.anyOf || items.oneOf || items.enum, items.enumNames)
    } else if (propType === 'boolean') {
      options = [
        { value: 'true', label: '是', description: '' },
        { value: 'false', label: '否', description: '' },
      ]
    } else if (prop.oneOf || prop.anyOf || prop.enum) {
      options = normalizeChoiceList(prop.oneOf || prop.anyOf || prop.enum, prop.enumNames)
    }

    const question = String(prop.title || '').trim()
      || (keys.length === 1 && usableMessage ? usableMessage : '')
      || key
    const detailParts = []
    if (prop.description) detailParts.push(String(prop.description).trim())
    if (questions.length === 0 && usableMessage && usableMessage !== question) {
      detailParts.unshift(usableMessage)
    }

    questions.push({
      key,
      otherKey,
      type: propType,
      question,
      detail: detailParts.join('\n'),
      options,
      multiSelect,
      required: requiredSet.has(key),
    })
  }

  return questions
}

function matchChoiceText(options, text) {
  const t = String(text || '').trim()
  if (!t || !options?.length) return null
  const exact = options.find((o) => o.value === t || o.label === t)
  if (exact) return exact.value
  const ci = options.find((o) => o.label.toLowerCase() === t.toLowerCase())
  if (ci) return ci.value
  if (/^\d+$/.test(t)) {
    const idx = Number(t) - 1
    if (idx >= 0 && idx < options.length) return options[idx].value
  }
  return null
}

function coercePrimitive(type, raw) {
  if (type === 'boolean') {
    const s = String(raw || '').trim().toLowerCase()
    if (s === 'true' || s === '1' || s === '是' || s === 'yes' || s === 'y') return true
    if (s === 'false' || s === '0' || s === '否' || s === 'no' || s === 'n') return false
    return Boolean(raw)
  }
  if (type === 'integer') {
    const n = Number.parseInt(String(raw), 10)
    return Number.isFinite(n) ? n : String(raw)
  }
  if (type === 'number') {
    const n = Number(String(raw))
    return Number.isFinite(n) ? n : String(raw)
  }
  return String(raw ?? '')
}

// 按原始 schema 将每道题的回答组装回 ACP elicitation content
export function buildElicitationContent(questions, answers) {
  const content = {}
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]
    const ans = answers[i]
    if (!q || !ans) continue

    if (ans.custom !== undefined) {
      const text = String(ans.custom).trim()
      if (q.otherKey) {
        content[q.otherKey] = text
      } else if (q.multiSelect) {
        const matched = matchChoiceText(q.options, text)
        content[q.key] = [matched ?? text]
      } else if (q.options.length && q.type !== 'boolean') {
        const matched = matchChoiceText(q.options, text)
        content[q.key] = matched ?? text
      } else {
        content[q.key] = coercePrimitive(q.type, text)
      }
      continue
    }

    const picked = Array.isArray(ans.selectedValues) ? ans.selectedValues : []
    if (q.multiSelect) {
      content[q.key] = picked
    } else if (picked.length) {
      content[q.key] = coercePrimitive(q.type, picked[0])
    }
  }
  return content
}

function lockedForResult(meta, result) {
  const base = {
    id: meta.id,
    header: meta.header,
    question: meta.question?.question || '',
    detail: meta.question?.detail || '',
    context: meta.context || '',
    options: meta.question?.options || [],
  }
  if (result?.timeout) {
    return askResultCard({ ...base, status: 'timeout', statusTitle: '提问已超时' })
  }
  if (result?.abort) {
    return askResultCard({ ...base, status: 'cancel', statusTitle: result.reasonTitle || '提问已取消' })
  }
  if (result?.custom !== undefined) {
    return askResultCard({ ...base, status: 'custom', custom: result.custom })
  }
  return askResultCard({
    ...base,
    status: 'selected',
    selectedValues: Array.isArray(result?.selectedValues) ? result.selectedValues : [],
    selectedLabels: Array.isArray(result?.selectedLabels) ? result.selectedLabels : [],
  })
}

export function createAskManager({
  sendCard,
  editCard,
  buzz = null,
  senderOf = null,
  waitBuzzMs = DEFAULT_WAIT_BUZZ_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  callbackSyncDelayMs = 1500,
  log = () => {},
} = {}) {
  if (typeof sendCard !== 'function') throw new Error('createAskManager 缺少 sendCard')
  if (typeof editCard !== 'function') throw new Error('createAskManager 缺少 editCard')

  const pending = new Map() // token -> rec
  const byRoute = new Map() // routeKey -> Set<token>
  const byMessage = new Map() // messageId -> token
  const activeFlows = new Map() // routeKey -> Set<{ aborted, reasonTitle }>

  function addFlow(routeKey, flow) {
    let set = activeFlows.get(routeKey)
    if (!set) {
      set = new Set()
      activeFlows.set(routeKey, set)
    }
    set.add(flow)
  }

  function removeFlow(routeKey, flow) {
    const set = activeFlows.get(routeKey)
    if (!set) return
    set.delete(flow)
    if (set.size === 0) activeFlows.delete(routeKey)
  }

  function addRec(rec) {
    pending.set(rec.id, rec)
    if (rec.messageId) byMessage.set(rec.messageId, rec.id)
    let set = byRoute.get(rec.routeKey)
    if (!set) {
      set = new Set()
      byRoute.set(rec.routeKey, set)
    }
    set.add(rec.id)
  }

  function removeRec(id) {
    const rec = pending.get(id)
    if (!rec) return null
    pending.delete(id)
    if (rec.messageId && byMessage.get(rec.messageId) === id) {
      byMessage.delete(rec.messageId)
    }
    const set = byRoute.get(rec.routeKey)
    if (set) {
      set.delete(id)
      if (set.size === 0) byRoute.delete(rec.routeKey)
    }
    if (rec.timeoutTimer) {
      clearTimeout(rec.timeoutTimer)
      rec.timeoutTimer = null
    }
    if (rec.buzzTimer) {
      clearTimeout(rec.buzzTimer)
      rec.buzzTimer = null
    }
    return rec
  }

  function settle(id, result) {
    const rec = removeRec(id)
    if (!rec) return null
    try { rec.resolve(result) } catch {}
    return rec
  }

  function firstPending(routeKey) {
    const set = byRoute.get(routeKey)
    if (!set || set.size === 0) return null
    for (const id of set) {
      const rec = pending.get(id)
      if (rec) return rec
    }
    return null
  }

  async function askOne(routeKey, q, { index, total, flow, context = '' }) {
    if (flow?.aborted) {
      return { abort: true, reasonTitle: flow.reasonTitle || '提问已取消', viaCallback: false }
    }
    const id = randomUUID()
    const header = total > 1 ? `需要你确认 (${index + 1}/${total})` : '需要你确认'
    const meta = { id, header, question: q, context }
    const card = askCard({
      id,
      header,
      question: q.question,
      detail: q.detail,
      context,
      options: q.options,
      multiSelect: q.multiSelect,
    })
    const messageId = await sendCard(routeKey, card)

    // sendCard 飞行期间若会话已被取消/清空，立刻锁掉刚发出的卡，避免孤卡残留
    if (flow?.aborted) {
      const res = { abort: true, reasonTitle: flow.reasonTitle || '提问已取消', viaCallback: false }
      if (messageId) {
        await Promise.resolve(editCard(routeKey, messageId, lockedForResult(meta, res))).catch(() => {})
      }
      return res
    }

    const result = await new Promise((resolve) => {
      const rec = {
        id,
        routeKey,
        messageId: messageId || '',
        header,
        context,
        question: q,
        selected: new Set(),
        resolve,
        timeoutTimer: null,
        buzzTimer: null,
      }
      addRec(rec)

      if (waitBuzzMs > 0 && typeof buzz === 'function') {
        rec.buzzTimer = setTimeout(() => {
          if (!pending.has(id)) return
          const openId = typeof senderOf === 'function' ? senderOf(routeKey) : ''
          if (!openId) return
          const hint = `还在等你回答：${String(q.question || '').slice(0, 40)}`
          void Promise.resolve(buzz(routeKey, openId, hint)).catch(() => {})
        }, waitBuzzMs)
        rec.buzzTimer.unref?.()
      }

      if (timeoutMs > 0) {
        rec.timeoutTimer = setTimeout(() => {
          settle(id, { timeout: true })
        }, timeoutMs)
      }
    })

    const locked = lockedForResult(meta, result)
    if (messageId) {
      if (result?.viaCallback) {
        // 卡片回调已返回新卡，延迟补一次幂等 editCard 防客户端漏渲染
        if (callbackSyncDelayMs > 0) {
          const syncTimer = setTimeout(() => {
            void Promise.resolve(editCard(routeKey, messageId, locked)).catch(() => {})
          }, callbackSyncDelayMs)
          syncTimer.unref?.()
        }
      } else {
        await Promise.resolve(editCard(routeKey, messageId, locked)).catch(() => {})
      }
    }

    return result
  }

  function buildCardForRec(rec) {
    return askCard({
      id: rec.id,
      header: rec.header,
      question: rec.question?.question || '',
      detail: rec.question?.detail || '',
      context: rec.context || '',
      options: rec.question?.options || [],
      multiSelect: Boolean(rec.question?.multiSelect),
      selectedValues: [...rec.selected],
    })
  }

  function resolvePending(routeKey, parsed) {
    const token = String(parsed?.value?.token || '')
    if (token) {
      const rec = pending.get(token)
      return rec && rec.routeKey === routeKey ? rec : null
    }
    const msgId = String(parsed?.messageId || '')
    if (msgId) {
      const id = byMessage.get(msgId)
      const rec = id ? pending.get(id) : null
      return rec && rec.routeKey === routeKey ? rec : null
    }
    return firstPending(routeKey)
  }

  function isAskFormAction(parsed) {
    const name = String(parsed?.name || '')
    if (name === 'submit' || name === 'submit_picks') return true
    const fv = parsed?.formValue
    return Boolean(fv && typeof fv === 'object' && Object.prototype.hasOwnProperty.call(fv, 'answer'))
  }

  return {
    hasPending(routeKey) {
      return Boolean(firstPending(routeKey)) || Boolean(activeFlows.get(routeKey)?.size)
    },

    canHandle(routeKey, parsed) {
      if (parsed?.value?.act === 'ask') return true
      const msgId = String(parsed?.messageId || '')
      if (msgId && byMessage.has(msgId)) {
        const rec = pending.get(byMessage.get(msgId))
        if (rec && rec.routeKey === routeKey) return true
      }
      return isAskFormAction(parsed)
    },

    async handleElicitation(routeKey, params = {}, { context = '' } = {}) {
      const questions = parseElicitationQuestions(params)
      const answers = []
      const flow = { aborted: false, reasonTitle: '' }
      addFlow(routeKey, flow)
      log('[ask] 发起提问', routeKey, `questions=${questions.length}`)

      try {
        for (let i = 0; i < questions.length; i++) {
          // 发卡前正文背景只在第 1 题卡片展示，多题场景避免后续重复刷屏
          const res = await askOne(routeKey, questions[i], {
            index: i,
            total: questions.length,
            flow,
            context: i === 0 ? String(context || '').trim() : '',
          })
          if (res?.timeout) {
            log('[ask] 超时取消', routeKey, `q=${i + 1}/${questions.length}`)
            return { action: 'cancel' }
          }
          if (res?.abort) {
            log('[ask] 已取消', routeKey, res.reasonTitle || 'cancel')
            return { action: 'cancel' }
          }
          answers.push(res)
        }

        const content = buildElicitationContent(questions, answers)
        log('[ask] 完成收集', routeKey, `keys=${Object.keys(content).join(',') || '-'}`)
        return { action: 'accept', content }
      } finally {
        removeFlow(routeKey, flow)
      }
    },

    handleCardAction(routeKey, parsed) {
      const action = parsed?.value || {}
      const rec = resolvePending(routeKey, parsed)
      if (!rec) {
        return { toast: { type: 'info', content: '这张提问卡已失效' } }
      }

      const q = rec.question
      let op = String(action.op || '')
      if (!op) {
        if (parsed?.name === 'submit_picks') op = 'multi'
        else if (isAskFormAction(parsed)) op = 'custom'
      }

      if (op === 'cancel') {
        const res = { abort: true, reasonTitle: '已取消提问', viaCallback: true }
        settle(rec.id, res)
        return {
          toast: { type: 'info', content: '已取消提问' },
          card: { type: 'raw', data: lockedForResult(rec, res) },
        }
      }

      if (op === 'toggle') {
        const optVal = String(action.opt || '')
        if (optVal && q.options.some((o) => o.value === optVal)) {
          if (parsed?.checked === true) rec.selected.add(optVal)
          else if (parsed?.checked === false) rec.selected.delete(optVal)
          else if (rec.selected.has(optVal)) rec.selected.delete(optVal)
          else rec.selected.add(optVal)
        }
        return {
          card: { type: 'raw', data: buildCardForRec(rec) },
        }
      }

      if (op === 'multi') {
        let picked = q.options.filter((o) => rec.selected.has(o.value))
        if (!picked.length) picked = checkedPicks(parsed, q.options)
        if (!picked.length) {
          return { toast: { type: 'info', content: '请至少选择一项' } }
        }
        const res = {
          selectedValues: picked.map((o) => o.value),
          selectedLabels: picked.map((o) => o.label),
          viaCallback: true,
        }
        settle(rec.id, res)
        return {
          toast: { type: 'success', content: '已选择' },
          card: { type: 'raw', data: lockedForResult(rec, res) },
        }
      }

      if (op === 'custom' || !action.opt) {
        const custom = formField(parsed, 'answer')
        if (!custom) {
          return { toast: { type: 'info', content: '请填写回答后再提交' } }
        }
        const res = { custom, viaCallback: true }
        settle(rec.id, res)
        return {
          toast: { type: 'success', content: '已提交回答' },
          card: { type: 'raw', data: lockedForResult(rec, res) },
        }
      }

      const optVal = String(action.opt)
      const matched = q.options.find((o) => o.value === optVal)
      const res = {
        selectedValues: [optVal],
        selectedLabels: [matched?.label || optVal],
        viaCallback: true,
      }
      settle(rec.id, res)
      return {
        toast: { type: 'success', content: '已选择' },
        card: { type: 'raw', data: lockedForResult(rec, res) },
      }
    },

    // 用户在飞书直接打字回复时，若该会话有待答提问，直接结算为自定义回答
    answerText(routeKey, text) {
      const clean = String(text || '').trim()
      if (!clean) return false
      const rec = firstPending(routeKey)
      if (!rec) return false
      settle(rec.id, { custom: clean, viaCallback: false })
      return true
    },

    cancelAll(routeKey, reasonTitle = '提问已取消') {
      const flows = activeFlows.get(routeKey)
      if (flows) {
        for (const f of flows) {
          f.aborted = true
          f.reasonTitle = reasonTitle
        }
      }
      const set = byRoute.get(routeKey)
      if (!set || set.size === 0) return 0
      const ids = [...set]
      for (const id of ids) {
        settle(id, { abort: true, reasonTitle, viaCallback: false })
      }
      return ids.length
    },

    cancelAllRoutes(reasonTitle = '提问已取消') {
      let count = 0
      const routes = new Set([...byRoute.keys(), ...activeFlows.keys()])
      for (const routeKey of routes) {
        count += this.cancelAll(routeKey, reasonTitle)
      }
      return count
    },
  }
}
