import { test } from 'node:test'
import assert from 'node:assert/strict'
import { progressCard } from '../src/lark.js'
import {
  createProgressTracker,
  detailOf,
  isToolFailed,
  toolDisplayName,
} from '../src/progress.js'
import { effortAlias } from '../src/models.js'

const sleep = (ms = 60) => new Promise((r) => setTimeout(r, ms))

function makeMockLark({ sendDelay = 0 } = {}) {
  let seq = 0
  const timeline = []
  const progressSends = []
  const edits = []
  const proseCards = []
  const finals = []
  const finalized = []
  const lark = {
    timeline,
    progressSends,
    edits,
    proseCards,
    finals,
    finalized,
    gate: null,
    release() {
      const g = this.gate
      this.gate = null
      if (g) g.resolve()
    },
    progressCard,
    async sendCard(_chatId, card) {
      if (this.gate) await this.gate.promise
      if (sendDelay) await sleep(sendDelay)
      const id = `card-${++seq}`
      progressSends.push({ id, card })
      edits.push({ id, card })
      timeline.push({ kind: card?.body?.elements?.[0]?.tag === 'collapsible_panel' ? 'progress' : 'card', id, card })
      return id
    },
    async editCard(id, card) {
      edits.push({ id, card })
      return true
    },
    async sendTextCard(_chatId, text) {
      if (sendDelay) await sleep(sendDelay)
      const id = `prose-${++seq}`
      proseCards.push({ id, text })
      timeline.push({ kind: 'prose', id, text })
      return id
    },
    async sendFinal(_chatId, text, alias) {
      if (sendDelay) await sleep(sendDelay)
      const id = `final-${++seq}`
      finals.push({ id, text, alias })
      timeline.push({ kind: 'final', id, text, alias })
      return id
    },
    async finalizeCard(msgId, text, alias) {
      finalized.push({ msgId, text, alias })
      return true
    },
  }
  return lark
}

function panelOf(card) {
  return (card?.body?.elements || []).find((e) => e.tag === 'collapsible_panel') || null
}
const panelTitle = (card) => String(panelOf(card)?.header?.title?.content || '').replace(/\*\*/g, '')
const panelLines = (card) => (panelOf(card)?.elements || []).map((e) => e.content)
const cardLast = (lark, id) => lark.edits.filter((e) => e.id === id).at(-1)?.card

// ── 工具名、摘要、失败判定 ────────────────────────────────────────────────

test('toolDisplayName 剥离多会话 MCP hash 后缀并映射内置工具名', () => {
  assert.equal(toolDisplayName('run_command'), 'Bash')
  assert.equal(toolDisplayName('read_file'), 'Read')
  assert.equal(toolDisplayName('edit_file'), 'Edit')
  assert.equal(toolDisplayName('mcp_feishu_send_file'), 'SendFile')
  assert.equal(toolDisplayName('mcp_feishu_4d581be5_send_file'), 'SendFile')
  assert.equal(toolDisplayName('mcp_docs_a1b2c3d4_search_knowledge'), 'Docs:search_knowledge')
  assert.equal(toolDisplayName('mcp_browser-mcp_fetch_page'), 'Browser-mcp:fetch_page')
})

test('detailOf 兼容 agy 大写驼峰参数、剥 cd 前缀、解析 heredoc', () => {
  assert.equal(detailOf('run_command', { CommandLine: 'cd /tmp && echo hi' }), 'echo hi')
  assert.equal(detailOf('run_command', { CommandLine: "python3 - <<'PY'\n# comment\nprint(1)\nPY" }), 'python3 print(1)')
  assert.equal(detailOf('read_file', { Path: `${process.env.HOME}/Projects/antigravity-feishu/src/index.js` }), '~/Projects/antigravity-feishu/src/index.js')
  assert.equal(detailOf('read_file', { Path: '/tmp/a.txt' }), '/tmp/a.txt')
  assert.equal(detailOf('search_web', { query: 'feishu card 2.0' }), 'feishu card 2.0')
})

test('isToolFailed 识别 agy status=completed 但 exit_code 非零的情况', () => {
  assert.equal(isToolFailed({
    status: 'completed',
    rawOutput: { exit_code: 2, output: 'Command exited with code 2.\nls: no such file' },
  }), true)
  assert.equal(isToolFailed({
    status: 'completed',
    rawOutput: { exit_code: 0, output: 'Command exited with code 0.\nok' },
  }), false)
  assert.equal(isToolFailed({
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'boom\n[exit code: 1]' } }],
  }), true)
  assert.equal(isToolFailed({ status: 'failed' }), true)
  assert.equal(isToolFailed({ status: 'completed', rawOutput: { isError: true } }), true)
  assert.equal(isToolFailed({
    name: 'read_file',
    status: 'completed',
    rawOutput: { output: 'log line: Command exited with code 1' },
  }), false)
})

// ── 状态机核心行为 ───────────────────────────────────────────────────────

test('纯问答轮：先建 Thinking 进度卡，轮结束定格 Done (1) 并独立发绿头卡', async () => {
  const lark = makeMockLark()
  const pt = createProgressTracker({ lark, aliasOf: () => 'g4n', contextPctOf: () => 12, debounceMs: 20 })

  const turn = pt.onTurnStart('c1')
  await sleep(40)
  assert.equal(lark.progressSends.length, 1)
  assert.equal(panelTitle(lark.progressSends[0].card), '[g4n-12%] Thinking...(1)')

  pt.onThoughtChunk('c1')
  pt.onThoughtChunk('c1')
  pt.onMessageChunk('c1', '第一句。')
  pt.onMessageChunk('c1', '第二句。')
  await pt.onTurnEnd('c1', { turn })
  await sleep(40)

  assert.equal(lark.progressSends.length, 1, '纯问答只建一张进度卡')
  const card = cardLast(lark, lark.progressSends[0].id)
  assert.equal(panelTitle(card), '[g4n-12%] Done (1)')
  assert.equal(panelLines(card).length, 1, '同一步思考去重只留 1 行')
  assert.match(panelLines(card)[0], /<font color='green'>•<\/font> Completed · Thinking/)

  assert.equal(lark.finals.length, 1)
  assert.equal(lark.finals[0].text, '第一句。第二句。')
  assert.equal(lark.finals[0].alias, 'g4n')
  assert.deepEqual(lark.timeline.map((x) => x.kind), ['progress', 'final'])
})

test('同一 toolCallId 四次 ACP 状态推送严格去重，并正确标绿/标红', async () => {
  const lark = makeMockLark()
  const pt = createProgressTracker({ lark, aliasOf: () => 'g4h', contextPctOf: () => 100, debounceMs: 20 })

  const turn = pt.onTurnStart('c1')
  await sleep(30)

  // 模拟 agy 真实 4 次推送：tool_call(in_progress) → update(pending) → update(in_progress) → update(completed)
  pt.onToolCall('c1', { toolCallId: 'id1', name: 'run_command', args: { CommandLine: 'echo hi' }, status: 'in_progress' })
  pt.onToolUpdate('c1', { toolCallId: 'id1', name: 'run_command', args: { CommandLine: 'echo hi' }, status: 'pending' })
  pt.onToolUpdate('c1', { toolCallId: 'id1', name: 'run_command', args: { CommandLine: 'echo hi' }, status: 'in_progress' })
  pt.onToolCall('c1', { toolCallId: 'id2', name: 'run_command', args: { CommandLine: 'ls /nope' }, status: 'in_progress' })
  await sleep(50)

  const mid = cardLast(lark, lark.progressSends[0].id)
  assert.equal(panelLines(mid).length, 3, 'Thinking + 2 个工具，不重复')
  assert.match(panelTitle(mid), /^\[g4h-100%\] Bash \+1\.\.\.\(3\)$/, '100% 满窗与并发 +1 正确显示')
  assert.match(panelLines(mid)[0], /Completed · Thinking/)

  pt.onToolUpdate('c1', { toolCallId: 'id1', status: 'completed', rawOutput: { exit_code: 0, output: 'hi' } })
  pt.onToolUpdate('c1', { toolCallId: 'id2', status: 'completed', rawOutput: { exit_code: 2, output: 'Command exited with code 2.' } })
  pt.onMessageChunk('c1', '检查完成。')
  await pt.onTurnEnd('c1', { turn })
  await sleep(40)

  const fin = cardLast(lark, lark.progressSends[0].id)
  assert.equal(panelTitle(fin), '[g4h-100%] Done (3)')
  assert.match(panelLines(fin)[1], /<font color='green'>•<\/font> Completed · Bash · echo hi/)
  assert.match(panelLines(fin)[2], /<font color='red'>•<\/font> Failed · Bash · ls \/nope/)
})

test('过程正文把旧进度卡顶上去后，后续工具在正文下方另开新卡且 sendChain 保序', async () => {
  const lark = makeMockLark({ sendDelay: 15 })
  const pt = createProgressTracker({ lark, aliasOf: () => 'g4n', contextPctOf: () => 8, debounceMs: 10 })

  const turn = pt.onTurnStart('c1')
  pt.onToolCall('c1', { toolCallId: 't1', name: 'read_file', args: { Path: '/tmp/a.txt' } })
  pt.onToolUpdate('c1', { toolCallId: 't1', status: 'completed' })
  // 过程正文
  pt.onMessageChunk('c1', '准备继续检查。')
  // 新工具到来：先 flush 过程正文，再在下方建新进度卡
  pt.onToolCall('c1', { toolCallId: 't2', name: 'run_command', args: { CommandLine: 'date' } })
  pt.onToolUpdate('c1', { toolCallId: 't2', status: 'completed' })
  pt.onMessageChunk('c1', '全部检查完毕。')
  await pt.onTurnEnd('c1', { turn })
  await sleep(50)

  assert.deepEqual(lark.timeline.map((x) => x.kind), ['progress', 'prose', 'progress', 'final'])
  const firstCard = cardLast(lark, lark.progressSends[0].id)
  const secondCard = cardLast(lark, lark.progressSends[1].id)
  assert.equal(panelTitle(firstCard), '[g4n-8%] Done (2)')
  assert.equal(panelLines(firstCard).length, 2)
  assert.equal(panelTitle(secondCard), '[g4n-8%] Done (1)')
  assert.equal(panelLines(secondCard).length, 1)
  assert.match(panelLines(secondCard)[0], /Bash · date/)
})

test('晚到的 tool_call_update 通过 doneCards 原地回改旧进度卡对应行', async () => {
  const lark = makeMockLark()
  const pt = createProgressTracker({ lark, aliasOf: () => 'g4n', contextPctOf: () => null, debounceMs: 10 })

  const turn = pt.onTurnStart('c1')
  pt.onToolCall('c1', { toolCallId: 'slow1', name: 'run_command', args: { CommandLine: 'make' } })
  await sleep(30)
  const firstId = lark.progressSends[0].id

  pt.onMessageChunk('c1', '先看下一步。')
  pt.onToolCall('c1', { toolCallId: 't2', name: 'read_file', args: { Path: '/tmp/b' } })
  await sleep(40)
  assert.equal(lark.progressSends.length, 2)

  // slow1 晚到失败结果：应原地改 firstId，不再新开卡
  pt.onToolUpdate('c1', { toolCallId: 'slow1', status: 'completed', rawOutput: { exit_code: 1 } })
  await sleep(30)

  assert.equal(lark.progressSends.length, 2)
  const oldCard = cardLast(lark, firstId)
  assert.equal(panelLines(oldCard).length, 2)
  assert.match(panelLines(oldCard)[1], /<font color='red'>•<\/font> Failed · Bash · make/)
  await pt.onTurnEnd('c1', { turn })
})

test('超过 24 行时只保留最新 24 行，但标题仍报真实总条数', async () => {
  const lark = makeMockLark()
  const pt = createProgressTracker({ lark, aliasOf: () => 'opus', contextPctOf: () => 25, debounceMs: 10 })

  const turn = pt.onTurnStart('c1')
  for (let i = 0; i < 30; i++) {
    pt.onToolCall('c1', { toolCallId: `k${i}`, name: 'read_file', args: { Path: `/tmp/f${i}.js` } })
  }
  await sleep(40)
  const card = cardLast(lark, lark.progressSends[0].id)
  assert.equal(panelLines(card).length, 24)
  assert.match(panelLines(card).at(-1), /f29\.js/)
  assert.match(panelTitle(card), /\(31\)$/, '1 Thinking + 30 Tools = 31')
  await pt.onTurnEnd('c1', { turn })
})

test('建卡 pending 期间到达收尾请求，落地后立即定格不卡在 Running', async () => {
  const lark = makeMockLark()
  let resolveGate
  lark.gate = { promise: new Promise((r) => { resolveGate = r }), resolve: () => resolveGate() }
  const pt = createProgressTracker({ lark, aliasOf: () => 'g4n', contextPctOf: () => 5, debounceMs: 10 })

  const turn = pt.onTurnStart('c1')
  pt.onToolCall('c1', { toolCallId: 't1', name: 'read_file', args: { Path: '/tmp/a' } })
  pt.onMessageChunk('c1', '好了。')
  const endPromise = pt.onTurnEnd('c1', { turn })
  await sleep(20)
  lark.release()
  await endPromise
  await sleep(40)

  const card = cardLast(lark, lark.progressSends[0].id)
  assert.equal(panelTitle(card), '[g4n-5%] Done (2)')
  assert.match(panelLines(card)[1], /Completed · Read/)
  assert.equal(lark.finals.length, 1)
})

test('末段无新正文但此前有过程正文时，轮末原地 finalizeCard 升绿头', async () => {
  const lark = makeMockLark()
  const pt = createProgressTracker({ lark, aliasOf: () => 'g4n', contextPctOf: () => 10, debounceMs: 10 })

  const turn = pt.onTurnStart('c1')
  pt.onMessageChunk('c1', '文件已发给你。')
  pt.onToolCall('c1', { toolCallId: 'f1', name: 'mcp_feishu_send_file', args: { file_path: '/tmp/a.html' } })
  pt.onToolUpdate('c1', { toolCallId: 'f1', status: 'completed' })
  await pt.onTurnEnd('c1', { turn })
  await sleep(30)

  assert.equal(lark.proseCards.length, 1)
  assert.equal(lark.finals.length, 0, '不补发重复绿头卡')
  assert.equal(lark.finalized.length, 1, '原地升级最后一张正文卡')
  assert.equal(lark.finalized[0].msgId, lark.proseCards[0].id)
  assert.equal(lark.finalized[0].alias, 'g4n')
})

test('审批拒绝 onToolRejected 立刻标红；出错与取消正确定格', async () => {
  const lark = makeMockLark()
  const pt = createProgressTracker({ lark, aliasOf: () => 'g4n', contextPctOf: () => 3, debounceMs: 10 })

  pt.onTurnStart('c1')
  pt.onToolCall('c1', { toolCallId: 'rm1', name: 'run_command', args: { CommandLine: 'rm -rf /tmp/x' } })
  await sleep(30)
  pt.onToolRejected('c1', 'rm1')
  await sleep(30)
  const card = cardLast(lark, lark.progressSends[0].id)
  assert.match(panelLines(card)[1], /<font color='red'>•<\/font> Failed · Bash/)

  pt.onMessageChunk('c1', '半截内容')
  await pt.onTurnError('c1', { schema: '2.0', header: { title: { tag: 'plain_text', content: '出错了' }, template: 'red' }, body: { elements: [] } })
  await sleep(30)

  const errFinal = cardLast(lark, lark.progressSends[0].id)
  assert.equal(panelTitle(errFinal), '[g4n-3%] Failed (2)')
  assert.equal(lark.proseCards.at(-1)?.text, '半截内容')
})

test('进度块前缀正确拼入 effort 缩写（low/med/hig/xhg/max）且不分档模型省略中间段', async () => {
  const mkSession = (model, eff, available) => ({
    configOptions: [
      { id: 'model', currentValue: model },
      { id: 'thought_level', currentValue: eff },
    ],
    models: { availableModels: available.map((modelId) => ({ modelId })) },
  })
  const allEfforts = ['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh']
  assert.equal(effortAlias(mkSession('gemini-4-neon', 'low', allEfforts)), 'low')
  assert.equal(effortAlias(mkSession('gemini-4-neon', 'medium', allEfforts)), 'med')
  assert.equal(effortAlias(mkSession('gemini-4-neon', 'high', allEfforts)), 'hig')
  assert.equal(effortAlias(mkSession('gemini-4-neon', 'xhigh', allEfforts)), 'xhg')
  assert.equal(effortAlias(mkSession('gemini-4-neon', 'max', [...allEfforts, 'gemini-4-neon-max'])), 'max')
  assert.equal(effortAlias(mkSession('gemini-pro-orchestrator-neon', 'xhigh', ['gemini-pro-orchestrator-neon'])), '')

  // 有 effort + 有百分比 → [g4n-xhg-10%]
  const lark1 = makeMockLark()
  const pt1 = createProgressTracker({ lark: lark1, aliasOf: () => 'g4n', effortOf: () => 'xhg', contextPctOf: () => 10, debounceMs: 10 })
  const t1 = pt1.onTurnStart('c1')
  pt1.onThoughtChunk('c1')
  await sleep(30)
  pt1.onMessageChunk('c1', 'ok')
  await pt1.onTurnEnd('c1', { turn: t1 })
  await sleep(30)
  assert.equal(panelTitle(cardLast(lark1, lark1.progressSends[0].id)), '[g4n-xhg-10%] Done (1)')
  assert.equal(lark1.finals[0].alias, 'g4n')

  // 有 effort + 无百分比 → [g4n-med]
  const lark2 = makeMockLark()
  const pt2 = createProgressTracker({ lark: lark2, aliasOf: () => 'g4n', effortOf: () => 'med', contextPctOf: () => null, debounceMs: 10 })
  const t2 = pt2.onTurnStart('c2')
  pt2.onThoughtChunk('c2')
  await sleep(30)
  await pt2.onTurnEnd('c2', { turn: t2 })
  await sleep(30)
  assert.equal(panelTitle(cardLast(lark2, lark2.progressSends[0].id)), '[g4n-med] Done (1)')

  // 无 effort（不分档）+ 有百分比 → [orch-n-10%]
  const lark3 = makeMockLark()
  const pt3 = createProgressTracker({ lark: lark3, aliasOf: () => 'orch-n', effortOf: () => '', contextPctOf: () => 10, debounceMs: 10 })
  const t3 = pt3.onTurnStart('c3')
  pt3.onThoughtChunk('c3')
  await sleep(30)
  await pt3.onTurnEnd('c3', { turn: t3 })
  await sleep(30)
  assert.equal(panelTitle(cardLast(lark3, lark3.progressSends[0].id)), '[orch-n-10%] Done (1)')
})

test('onTurnStart 自定义 label/detail（如 /compact）且中途来 thought_chunk 不重复追行', async () => {
  const lark = makeMockLark()
  const pt = createProgressTracker({ lark, aliasOf: () => 'g4n', effortOf: () => 'hig', contextPctOf: () => 29, debounceMs: 10 })
  const turn = pt.onTurnStart('c-compact', { label: 'compacting', detail: '压缩上下文' })
  await sleep(30)
  const id = lark.progressSends[0].id
  assert.equal(panelTitle(cardLast(lark, id)), '[g4n-hig-29%] Compacting...(1)')
  assert.deepEqual(panelLines(cardLast(lark, id)), ["<font color='blue'>•</font> Running · Compacting · 压缩上下文"])

  pt.onThoughtChunk('c-compact')
  await sleep(30)
  assert.equal(panelLines(cardLast(lark, id)).length, 1)

  const endRes = await pt.onTurnEnd('c-compact', { turn })
  await sleep(30)
  assert.deepEqual(endRes, { hasProse: false, hadTools: false })
  assert.equal(panelTitle(cardLast(lark, id)), '[g4n-hig-29%] Done (1)')
  assert.deepEqual(panelLines(cardLast(lark, id)), ["<font color='green'>•</font> Completed · Compacting · 压缩上下文"])
})

test('onSteer 标记旧进度卡迁出：在途工具原地变绿，插话后的新步骤另开新进度卡', async () => {
  const lark = makeMockLark()
  const pt = createProgressTracker({ lark, aliasOf: () => 'g4n', effortOf: () => 'hig', contextPctOf: () => 20, debounceMs: 10 })
  const turn = pt.onTurnStart('c-steer')
  pt.onToolCall('c-steer', { toolCallId: 'tc_1', name: 'run_command', args: { CommandLine: 'sleep 4' } })
  await sleep(30)
  assert.equal(lark.progressSends.length, 1)
  const firstId = lark.progressSends[0].id

  // 用户在工具执行中插话
  pt.onSteer('c-steer')

  // 原工具完成：仍在旧卡原地变绿
  pt.onToolUpdate('c-steer', { toolCallId: 'tc_1', name: 'run_command', status: 'completed' })
  await sleep(30)
  assert.equal(lark.progressSends.length, 1)
  assert.ok(panelLines(cardLast(lark, firstId)).some((l) => l.includes('green') && l.includes('Bash')))

  // 插话后的新思考/工具：旧卡定格，新进度卡开在用户插话下方
  pt.onThoughtChunk('c-steer')
  pt.onToolCall('c-steer', { toolCallId: 'tc_2', name: 'read_file', args: { Path: '/tmp/a.txt' } })
  pt.onToolUpdate('c-steer', { toolCallId: 'tc_2', name: 'read_file', status: 'completed' })
  await sleep(30)
  assert.equal(lark.progressSends.length, 2)
  const secondId = lark.progressSends[1].id
  assert.equal(panelTitle(cardLast(lark, firstId)), '[g4n-hig-20%] Done (2)')

  // 整轮最终结束：新卡定格，只发一张绿头最终卡，支持 finalTag 并返回 finalCard 供异步回填
  pt.onMessageChunk('c-steer', '插话也一并处理好了')
  const endRes = await pt.onTurnEnd('c-steer', { turn, finalTag: '5h-59% wk-56%' })
  await sleep(30)
  assert.equal(panelTitle(cardLast(lark, secondId)), '[g4n-hig-20%] Done (2)')
  assert.equal(lark.finals.length, 1)
  assert.equal(lark.finals[0].text, '插话也一并处理好了')
  assert.equal(lark.finals[0].alias, 'g4n · 5h-59% wk-56%')
  assert.equal(endRes.finalCard?.alias, 'g4n')
  assert.equal(endRes.finalCard?.text, '插话也一并处理好了')
  assert.ok(endRes.finalCard?.msgId)
})

test('并行工具集中完成走防抖合并，避免瞬间连打 editCard 触发频控', async () => {
  const lark = makeMockLark()
  const pt = createProgressTracker({ lark, aliasOf: () => 'g4n', contextPctOf: () => 5, debounceMs: 50 })
  const turn = pt.onTurnStart('c-burst')
  await sleep(70)
  for (let i = 1; i <= 5; i++) {
    pt.onToolCall('c-burst', { toolCallId: `p${i}`, name: 'read_file', args: { Path: `/tmp/f${i}.js` } })
  }
  await sleep(70)
  const before = lark.edits.length
  for (let i = 1; i <= 5; i++) {
    pt.onToolUpdate('c-burst', { toolCallId: `p${i}`, name: 'read_file', status: 'completed' })
  }
  await sleep(80)
  const delta = lark.edits.length - before
  assert.ok(delta <= 2, `期望合并为 ≤2 次 editCard，实际 ${delta} 次`)
  await pt.onTurnEnd('c-burst', { turn })
})
