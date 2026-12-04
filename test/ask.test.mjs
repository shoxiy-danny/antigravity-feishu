import test from 'node:test'
import assert from 'node:assert/strict'
import { askCard, askResultCard, checkedPicks, formField, parseCardAction } from '../src/cards.js'
import { buildElicitationContent, createAskManager, parseElicitationQuestions } from '../src/ask.js'
import { createProgressTracker } from '../src/progress.js'

function collectByTag(elements, tag, out = []) {
  for (const el of elements || []) {
    if (!el || typeof el !== 'object') continue
    if (el.tag === tag) out.push(el)
    if (Array.isArray(el.elements)) collectByTag(el.elements, tag, out)
    if (Array.isArray(el.columns)) {
      for (const col of el.columns) collectByTag(col.elements, tag, out)
    }
  }
  return out
}

const AGY_SAMPLE_PARAMS = {
  sessionId: 'sess-1',
  toolCallId: 'call_1',
  mode: 'form',
  message: 'The agent has 2 questions.',
  requestedSchema: {
    type: 'object',
    properties: {
      q1: {
        type: 'string',
        title: '吃什么',
        oneOf: [
          { const: '1', title: '火锅' },
          { const: '2', title: '烧烤' },
        ],
      },
      q1_other: {
        type: 'string',
        title: 'Other',
        description: 'Optional free-form answer to: 吃什么',
      },
      q2: {
        type: 'array',
        title: '喝什么',
        items: {
          anyOf: [
            { const: '1', title: '水' },
            { const: '2', title: '茶' },
            { const: '3', title: '可乐' },
          ],
        },
      },
      q2_other: {
        type: 'string',
        title: 'Other',
        description: 'Optional free-form answer to: 喝什么',
      },
    },
  },
}

test('parseElicitationQuestions 精准解析 agy ask_question 单选+多选及配对 _other 字段', () => {
  const qs = parseElicitationQuestions(AGY_SAMPLE_PARAMS)
  assert.equal(qs.length, 2)

  assert.equal(qs[0].key, 'q1')
  assert.equal(qs[0].otherKey, 'q1_other')
  assert.equal(qs[0].question, '吃什么')
  assert.equal(qs[0].multiSelect, false)
  assert.deepEqual(qs[0].options, [
    { value: '1', label: '火锅', description: '' },
    { value: '2', label: '烧烤', description: '' },
  ])

  assert.equal(qs[1].key, 'q2')
  assert.equal(qs[1].otherKey, 'q2_other')
  assert.equal(qs[1].question, '喝什么')
  assert.equal(qs[1].multiSelect, true)
  assert.equal(qs[1].options.length, 3)
  assert.equal(qs[1].detail, '')
})

test('parseElicitationQuestions 与 buildElicitationContent 兼容通用 enum / boolean / number / string schema', () => {
  const qs = parseElicitationQuestions({
    message: '请确认发布参数',
    requestedSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', title: '目标环境', enum: ['staging', 'prod'] },
        confirm: { type: 'boolean', title: '是否立即生效' },
        replicas: { type: 'integer', title: '副本数' },
      },
      required: ['env'],
    },
  })
  assert.equal(qs.length, 3)
  assert.equal(qs[0].detail, '请确认发布参数')
  assert.equal(qs[1].options.length, 2)
  assert.equal(qs[2].options.length, 0)

  const content = buildElicitationContent(qs, [
    { custom: '2' },
    { selectedValues: ['true'] },
    { custom: '3' },
  ])
  assert.deepEqual(content, { env: 'prod', confirm: true, replicas: 3 })
})

test('askCard 宽卡美化：内嵌背景说明、完整不截断左右分栏选项、推荐标签与多选完整文案', () => {
  const single = askCard({
    id: 'tok-single-1',
    header: '需要你确认 (1/2)',
    context: '目前共有 25 个未提交文件，其中 README 包含本机两个 bot 的 appId。',
    question: '怎么提交并 push？',
    options: [
      { value: '1', label: '(Recommended) 脱敏后全推：去掉本机两个 appId，其余全部提交到主分支' },
      { value: '2', label: '只推代码 — 额外排除 docs/ 下两篇设计评审文档' },
    ],
  })
  assert.equal(single.schema, '2.0')
  assert.equal(single.config.width_mode, 'fill')
  assert.equal(single.header.template, 'indigo')
  assert.equal(single.header.title.content, '需要你确认 (1/2)')
  assert.equal(single.header.text_tag_list[0].text.content, '单选')

  const mds = collectByTag(single.body.elements, 'markdown')
  assert.ok(mds.some((m) => m.content.includes('背景说明')))
  assert.ok(mds.some((m) => m.content.includes('25 个未提交文件')))
  // 左侧完整不截断，且自动提取推荐标签与说明分层
  assert.ok(mds.some((m) => m.content.includes('**1. 脱敏后全推**') && m.content.includes('推荐') && m.content.includes('去掉本机两个 appId')))
  assert.ok(mds.some((m) => m.content.includes('**2. 只推代码**') && m.content.includes('额外排除 docs/')))

  const btns = collectByTag(single.body.elements, 'button')
  const pickBtns = btns.filter((b) => b.behaviors?.[0]?.value?.op === 'pick')
  assert.equal(pickBtns.length, 2)
  assert.equal(pickBtns[0].text.content, '选择')
  assert.equal(pickBtns[0].type, 'primary')
  assert.equal(pickBtns[1].type, 'default')
  assert.ok(btns.some((b) => b.behaviors?.[0]?.value?.op === 'cancel'))

  // 长背景说明使用默认展开折叠面板
  const longCtx = askCard({
    id: 'tok-long-ctx',
    context: '前情说明。'.repeat(180),
    question: '继续吗？',
    options: [{ value: '1', label: '继续' }],
  })
  const panels = collectByTag(longCtx.body.elements, 'collapsible_panel')
  assert.equal(panels.length, 1)
  assert.equal(panels[0].expanded, true)

  // 多选 checker 不放进 form 容器，每个 checker 自带 toggle 回调，整卡至多保留一个自定义输入 form
  const multi = askCard({
    id: 'tok-multi-1',
    question: '要启用哪些能力？',
    options: [
      { value: '1', label: '(Recommended) 完整保留很长很长很长很长很长很长很长很长很长很长的选项文案绝不截断', description: '附带详细说明' },
      { value: '2', label: '简短项' },
    ],
    multiSelect: true,
    selectedValues: ['1'],
  })
  const multiForms = collectByTag(multi.body.elements, 'form')
  assert.equal(multiForms.length, 1, '多选卡至多一个 form（自定义输入），避免双 form 冲突')
  const checkers = collectByTag(multi.body.elements, 'checker')
  assert.equal(checkers.length, 2)
  assert.equal(checkers[0].text.tag, 'lark_md')
  assert.match(checkers[0].text.content, /绝不截断/)
  assert.equal(checkers[0].checked, true)
  assert.equal(checkers[0].behaviors?.[0]?.value?.op, 'toggle')
  assert.equal(checkers[1].text.tag, 'lark_md')
  assert.equal(checkers[1].checked, false)
  const submitMultiBtn = collectByTag(multi.body.elements, 'button')
    .find((b) => b.behaviors?.[0]?.value?.op === 'multi')
  assert.equal(submitMultiBtn.text.content, '提交已选 (1)')
  assert.equal(submitMultiBtn.form_action_type, undefined)
  // 自定义输入表单提交按钮只配 form_action_type: 'submit'，不混写 behaviors
  const customSubmitBtn = collectByTag(multiForms[0].elements, 'button')[0]
  assert.equal(customSubmitBtn.form_action_type, 'submit')
  assert.equal(customSubmitBtn.name, 'submit')
  assert.equal(customSubmitBtn.behaviors, undefined)
})

test('askResultCard 收卡后完整保留所有原选项（已选高亮+未选灰字）及折叠背景说明', () => {
  const picked = askResultCard({
    id: 'tok-res-1',
    header: '需要你确认',
    question: '怎么提交？',
    context: '这是发卡前的详细背景说明。',
    options: [
      { value: '1', label: '脱敏后全推：保留文档' },
      { value: '2', label: '只推代码：排除设计稿' },
      { value: '3', label: '暂缓推送' },
    ],
    status: 'selected',
    selectedValues: ['2'],
    selectedLabels: ['只推代码：排除设计稿'],
  })
  assert.equal(picked.header.template, 'green')
  assert.equal(picked.header.text_tag_list[0].text.content, '已选择')
  const mds = collectByTag(picked.body.elements, 'markdown')
  const listMd = mds.find((m) => m.content.includes('○ 1. 脱敏后全推'))
  assert.ok(listMd, '未选选项 1 必须保留可见')
  assert.match(listMd.content, /●.*2\. 只推代码.*已选/)
  assert.match(listMd.content, /○ 3\. 暂缓推送/)
  const panels = collectByTag(picked.body.elements, 'collapsible_panel')
  assert.equal(panels.length, 1)
  assert.equal(panels[0].expanded, false)
  assert.match(panels[0].header.title.content, /背景说明/)

  const customRes = askResultCard({
    id: 'tok-res-2',
    question: '吃什么？',
    options: [{ value: '1', label: '火锅' }, { value: '2', label: '烧烤' }],
    status: 'custom',
    custom: '想吃拉面',
  })
  assert.equal(customRes.header.template, 'green')
  const customMds = collectByTag(customRes.body.elements, 'markdown')
  assert.ok(customMds.some((m) => m.content.includes('想吃拉面')))
  assert.ok(customMds.some((m) => m.content.includes('○ 1. 火锅') && m.content.includes('○ 2. 烧烤')))
})

test('parseCardAction / formField / checkedPicks 正确读取 2.0 表单（含字符串 form_value）与 checker 状态', () => {
  const parsed = parseCardAction({
    event: {
      operator: { open_id: 'ou_1' },
      context: { open_chat_id: 'oc_1', open_message_id: 'om_1' },
      action: {
        tag: 'button',
        name: 'submit_picks',
        value: { act: 'ask', token: 't1', op: 'multi' },
        form_value: JSON.stringify({ pick_0: true, pick_1: false, pick_2: 'true', answer: '  补充说明  ' }),
      },
    },
  })
  assert.equal(formField(parsed, 'answer'), '补充说明')
  assert.deepEqual(
    checkedPicks(parsed, [{ value: '1', label: '水' }, { value: '2', label: '茶' }, { value: '3', label: '可乐' }]).map((x) => x.value),
    ['1', '3'],
  )

  const checkEv = parseCardAction({
    event: {
      operator: { open_id: 'ou_1' },
      context: { open_chat_id: 'oc_1', open_message_id: 'om_1' },
      action: {
        tag: 'checker',
        name: 'pick_0',
        checked: true,
        value: { act: 'ask', token: 't1', op: 'toggle', opt: '1' },
      },
    },
  })
  assert.equal(checkEv.checked, true)
  assert.equal(checkEv.value.op, 'toggle')
})

test('createAskManager 端到端：首题嵌入背景说明 + 收卡保留全量选项 + 多选与跨 bot 隔离', async () => {
  const sent = []
  const edited = []
  const mgr = createAskManager({
    sendCard: async (routeKey, card) => {
      const id = `om_${sent.length + 1}`
      sent.push({ id, routeKey, card })
      return id
    },
    editCard: async (routeKey, messageId, card) => {
      edited.push({ routeKey, messageId, card })
    },
    waitBuzzMs: 0,
    timeoutMs: 0,
    callbackSyncDelayMs: 0,
  })

  const flow = mgr.handleElicitation('app1::oc_1', AGY_SAMPLE_PARAMS, { context: '今晚聚餐前请先定主食和饮品。' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(sent.length, 1)
  assert.equal(mgr.hasPending('app1::oc_1'), true)
  assert.ok(collectByTag(sent[0].card.body.elements, 'markdown').some((m) => m.content.includes('今晚聚餐前')))

  const q1PickBtn = collectByTag(sent[0].card.body.elements, 'button')
    .find((b) => b.behaviors?.[0]?.value?.op === 'pick' && b.behaviors[0].value.opt === '2')
  const tok1 = q1PickBtn.behaviors[0].value.token

  // 另一个 bot 不能操作该提问卡
  const cross = mgr.handleCardAction('app2::oc_1', { value: { act: 'ask', token: tok1, op: 'pick', opt: '2' } })
  assert.match(cross.toast.content, /失效/)
  assert.equal(mgr.hasPending('app1::oc_1'), true)

  // 正确 bot 点选第 2 项「烧烤」，收卡保留「火锅」与「烧烤」且背景说明折起
  const ack1 = mgr.handleCardAction('app1::oc_1', { value: { act: 'ask', token: tok1, op: 'pick', opt: '2' } })
  assert.equal(ack1.card.data.header.template, 'green')
  const ack1Mds = collectByTag(ack1.card.data.body.elements, 'markdown')
  assert.ok(ack1Mds.some((m) => m.content.includes('○ 1. 火锅') && m.content.includes('2. 烧烤')))
  assert.equal(collectByTag(ack1.card.data.body.elements, 'collapsible_panel').length, 1)

  // 第 2 题不重复背景说明
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(sent.length, 2)
  assert.equal(collectByTag(sent[1].card.body.elements, 'markdown').some((m) => m.content.includes('今晚聚餐前')), false)

  const q2Checkers = collectByTag(sent[1].card.body.elements, 'checker')
  assert.equal(q2Checkers.length, 3)
  const q2Submit = collectByTag(sent[1].card.body.elements, 'button')
    .find((b) => b.behaviors?.[0]?.value?.op === 'multi')
  const tok2 = q2Submit.behaviors[0].value.token

  // 未勾选时直接提交应提示至少选一项
  const emptyAck = mgr.handleCardAction('app1::oc_1', {
    value: { act: 'ask', token: tok2, op: 'multi' },
    formValue: {},
  })
  assert.match(emptyAck.toast.content, /至少选择一项/)
  assert.equal(emptyAck.card, undefined)

  // 逐项勾选第 3 项、第 1 项，再取消又勾回第 1 项，卡片原地同步勾选态与计数
  const t1 = mgr.handleCardAction('app1::oc_1', {
    value: q2Checkers[2].behaviors[0].value,
    checked: true,
  })
  assert.equal(collectByTag(t1.card.data.body.elements, 'button').find((b) => b.behaviors?.[0]?.value?.op === 'multi').text.content, '提交已选 (1)')

  const t2 = mgr.handleCardAction('app1::oc_1', {
    value: q2Checkers[0].behaviors[0].value,
    checked: true,
  })
  const t2Checkers = collectByTag(t2.card.data.body.elements, 'checker')
  assert.equal(t2Checkers[0].checked, true)
  assert.equal(t2Checkers[1].checked, false)
  assert.equal(t2Checkers[2].checked, true)
  assert.equal(collectByTag(t2.card.data.body.elements, 'button').find((b) => b.behaviors?.[0]?.value?.op === 'multi').text.content, '提交已选 (2)')

  // 点「提交已选」按原选项顺序返回 ['1', '3']
  const ack2 = mgr.handleCardAction('app1::oc_1', {
    value: { act: 'ask', token: tok2, op: 'multi' },
    formValue: {},
  })
  assert.equal(ack2.card.data.header.template, 'green')
  const ack2Mds = collectByTag(ack2.card.data.body.elements, 'markdown')
  assert.ok(ack2Mds.some((m) => m.content.includes('1. 水') && m.content.includes('○ 2. 茶') && m.content.includes('3. 可乐')))

  const res = await flow
  assert.deepEqual(res, {
    action: 'accept',
    content: { q1: '2', q2: ['1', '3'] },
  })
  assert.equal(mgr.hasPending('app1::oc_1'), false)
  assert.equal(edited.length, 0)
})

test('createAskManager 支持直接打字回答与自定义表单回答，写入 _other 字段并保留原选项', async () => {
  const sent = []
  const edited = []
  const mgr = createAskManager({
    sendCard: async (routeKey, card) => {
      const id = `om_${sent.length + 1}`
      sent.push({ id, routeKey, card })
      return id
    },
    editCard: async (routeKey, messageId, card) => {
      edited.push({ routeKey, messageId, card })
    },
    waitBuzzMs: 0,
    timeoutMs: 0,
    callbackSyncDelayMs: 0,
  })

  const flow = mgr.handleElicitation('app1::oc_2', AGY_SAMPLE_PARAMS)
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(mgr.answerText('app1::oc_2', '我想吃麻辣烫'), true)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(edited.length, 1)
  assert.equal(edited[0].card.header.template, 'green')
  assert.equal(edited[0].card.header.text_tag_list[0].text.content, '已回答')
  const e1Mds = collectByTag(edited[0].card.body.elements, 'markdown')
  assert.ok(e1Mds.some((m) => m.content.includes('我想吃麻辣烫')))
  assert.ok(e1Mds.some((m) => m.content.includes('○ 1. 火锅') && m.content.includes('○ 2. 烧烤')))

  assert.equal(sent.length, 2)
  const msg2 = sent[1].id

  // 飞书 2.0 表单纯 form_action_type=submit 回调不带 action.value，按 messageId + name='submit' 精准路由
  const parsedEmpty = parseCardAction({
    event: {
      operator: { open_id: 'ou_1' },
      context: { open_chat_id: 'oc_2', open_message_id: msg2 },
      action: { tag: 'button', name: 'submit', form_value: { answer: '   ' } },
    },
  })
  assert.equal(mgr.canHandle('app1::oc_2', parsedEmpty), true)
  const emptyCustom = mgr.handleCardAction('app1::oc_2', parsedEmpty)
  assert.match(emptyCustom.toast.content, /填写回答/)

  // 旧卡片的表单提交不会误答当前卡
  const staleSubmit = mgr.handleCardAction('app1::oc_2', parseCardAction({
    event: {
      operator: { open_id: 'ou_1' },
      context: { open_chat_id: 'oc_2', open_message_id: 'om_old' },
      action: { tag: 'button', name: 'submit', form_value: { answer: '误触旧卡' } },
    },
  }))
  assert.match(staleSubmit.toast.content, /失效/)

  const okCustom = mgr.handleCardAction('app1::oc_2', parseCardAction({
    event: {
      operator: { open_id: 'ou_1' },
      context: { open_chat_id: 'oc_2', open_message_id: msg2 },
      action: { tag: 'button', name: 'submit', form_value: { answer: '冰美式' } },
    },
  }))
  assert.equal(okCustom.card.data.header.template, 'green')

  const res = await flow
  assert.deepEqual(res, {
    action: 'accept',
    content: { q1_other: '我想吃麻辣烫', q2_other: '冰美式' },
  })
})

test('createAskManager 取消按钮、外部 cancelAll、超时与等待 buzz 均正确收口并保留选项', async () => {
  const sent = []
  const edited = []
  const buzzed = []
  const mgr = createAskManager({
    sendCard: async (routeKey, card) => {
      const id = `om_${sent.length + 1}`
      sent.push({ id, routeKey, card })
      return id
    },
    editCard: async (routeKey, messageId, card) => {
      edited.push({ routeKey, messageId, card })
    },
    buzz: async (routeKey, openId, text) => {
      buzzed.push({ routeKey, openId, text })
    },
    senderOf: () => 'ou_user1',
    waitBuzzMs: 25,
    timeoutMs: 80,
    callbackSyncDelayMs: 0,
  })

  const timedOut = await mgr.handleElicitation('app1::oc_t', {
    requestedSchema: { type: 'object', properties: { q1: { type: 'string', title: '确认？', oneOf: [{ const: '1', title: '好' }] } } },
  })
  assert.deepEqual(timedOut, { action: 'cancel' })
  assert.equal(buzzed.length, 1)
  assert.match(buzzed[0].text, /确认/)
  assert.equal(edited.at(-1).card.header.text_tag_list[0].text.content, '已超时')

  const flowBtn = mgr.handleElicitation('app1::oc_btn', AGY_SAMPLE_PARAMS)
  await new Promise((r) => setTimeout(r, 10))
  const cancelBtn = collectByTag(sent.at(-1).card.body.elements, 'button')
    .find((b) => b.behaviors?.[0]?.value?.op === 'cancel')
  const ackCancel = mgr.handleCardAction('app1::oc_btn', { value: cancelBtn.behaviors[0].value })
  assert.equal(ackCancel.card.data.header.template, 'grey')
  assert.equal(ackCancel.card.data.header.text_tag_list[0].text.content, '已取消提问')
  assert.ok(collectByTag(ackCancel.card.data.body.elements, 'markdown').some((m) => m.content.includes('○ 1. 火锅')))
  assert.deepEqual(await flowBtn, { action: 'cancel' })

  const flow2 = mgr.handleElicitation('app1::oc_c', AGY_SAMPLE_PARAMS)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(mgr.cancelAll('app1::oc_c', '已取消'), 1)
  assert.deepEqual(await flow2, { action: 'cancel' })
  assert.equal(edited.at(-1).card.header.text_tag_list[0].text.content, '已取消')
})

test('progressTracker 紧贴 ask_question 前的正文被内嵌消费，超长正文先串行发出且不丢字', async () => {
  const sentTexts = []
  const sentCards = []
  const fakeLark = {
    progressCard: (p) => p,
    sendCard: async (_chat, card) => {
      sentCards.push(card)
      return `card_${sentCards.length}`
    },
    editCard: async () => {},
    sendTextCard: async (_chat, text) => {
      sentTexts.push(text)
      return `txt_${sentTexts.length}`
    },
    sendFinal: async (_chat, text) => {
      sentTexts.push(`FINAL:${text}`)
      return `fin_${sentTexts.length}`
    },
    finalizeCard: async () => {},
  }
  const tracker = createProgressTracker({
    lark: fakeLark,
    aliasOf: () => 'g4n',
    debounceMs: 0,
  })

  // 1. 短正文紧贴 ask_question：不单独发卡，直接由 consumeAskContext 拿走写进提问卡
  tracker.onTurnStart('oc_1')
  tracker.onMessageChunk('oc_1', '我先检查了三个方案，各有优劣，请确认：')
  tracker.onToolCall('oc_1', { toolCallId: 'c1', name: 'ask_question', args: { questions: [{ question: '选哪个？' }] } })
  assert.equal(sentTexts.length, 0)
  const ctx = tracker.consumeAskContext('oc_1')
  assert.equal(ctx, '我先检查了三个方案，各有优劣，请确认：')
  assert.equal(sentTexts.length, 0)

  // 2. 超长正文（>2500字）：先串行发出独立正文卡，consumeAskContext 返回空，提问卡排在其后
  tracker.onTurnStart('oc_2')
  const longText = '这是一段很长的分析说明。'.repeat(260)
  tracker.onMessageChunk('oc_2', longText)
  tracker.onToolCall('oc_2', { toolCallId: 'c2', name: 'ask_question', args: { questions: [{ question: '怎么走？' }] } })
  const ctxLong = tracker.consumeAskContext('oc_2')
  await tracker.afterSend('oc_2', () => { sentTexts.push('ASK_CARD') })
  assert.equal(ctxLong, '')
  assert.equal(sentTexts[0], longText)
  assert.equal(sentTexts[1], 'ASK_CARD')

  // 3. 异常未触发 consumeAskContext 时，轮末兜底发出不丢字
  tracker.onTurnStart('oc_3')
  tracker.onMessageChunk('oc_3', '未消费的兜底正文')
  tracker.onToolCall('oc_3', { toolCallId: 'c3', name: 'ask_question', args: {} })
  await tracker.onTurnEnd('oc_3')
  assert.ok(sentTexts.some((t) => t.includes('未消费的兜底正文')))
})
