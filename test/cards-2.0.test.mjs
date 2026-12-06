import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractAutoReview, formatAutoReviewReason } from '../src/acp-client.js'
import {
  LarkBridge,
  finalReplyCard,
  markdownToFeishuCard,
  progressCard,
} from '../src/lark.js'
import {
  approvalCard,
  compactDoneCard,
  configCard,
  effortCard,
  errorCard,
  lockedCard,
  noticeCard,
  parseCardAction,
  quotaCard,
  sessionsCard,
  statusCard,
} from '../src/cards.js'
import {
  currentEffort,
  flattenModelOptions,
  groupModels,
  modelAliasById,
  parseModelOverride,
  resolveTargetEffort,
  resolveTargetModel,
} from '../src/models.js'
import { fmtReset } from '../src/usage.js'

test('markdownToFeishuCard 空 title 不写 header，避免 2.0 渲染空色带', () => {
  const plain = markdownToFeishuCard('', '这是一段过程正文。')
  assert.equal(plain.schema, '2.0')
  assert.equal(plain.header, undefined)
  assert.equal(plain.body.elements[0].content, '这是一段过程正文。')

  const done = finalReplyCard('g4n', '终局回复。')
  assert.equal(done.schema, '2.0')
  assert.equal(done.header.template, 'green')
  assert.equal(done.header.title.content, 'Done · g4n')
})

test('markdownToFeishuCard 正确转换原生 2.0 表格、合并列表、标题、代码块与分割线', () => {
  const md = [
    '# 一级标题',
    '',
    '| 项 | 结果 |',
    '|---|---|',
    '| A | 通过 |',
    '| B | 失败 |',
    '',
    '- 列表一',
    '- 列表二',
    '',
    '1. 步骤一',
    '2. 步骤二',
    '',
    '---',
    '```js',
    'console.log(1)',
    '```',
  ].join('\n')

  const card = markdownToFeishuCard('', md)
  const els = card.body.elements
  assert.equal(els[0].text_size, 'large')
  assert.equal(els[1].tag, 'table')
  assert.equal(els[1].columns.length, 2)
  assert.equal(els[1].rows.length, 2)
  assert.equal(els[1].rows[0].col_1, '通过')
  assert.equal(els[2].content, '- 列表一\n- 列表二')
  assert.equal(els[3].content, '1. 步骤一\n2. 步骤二')
  assert.equal(els[4].tag, 'hr')
  assert.match(els[5].content, /^```JS\nconsole\.log\(1\)\n```$/)
})

test('progressCard 无 header 且默认折叠浅灰底', () => {
  const card = progressCard({
    label: '[g4n-10%] Bash...(2)',
    lines: ["<font color='green'>•</font> Completed · Thinking", "<font color='blue'>•</font> Running · Bash · ls"],
  })
  assert.equal(card.schema, '2.0')
  assert.equal(card.header, undefined)
  const panel = card.body.elements[0]
  assert.equal(panel.tag, 'collapsible_panel')
  assert.equal(panel.expanded, false)
  assert.equal(panel.background_color, 'grey-50')
  assert.equal(panel.header.title.content, '**[g4n-10%] Bash...(2)**')
  assert.equal(panel.elements.length, 2)
})

test('sendTextCard 与 sendFinal 在 2.0 卡片被拒时自动降级重发，不丢回复', async () => {
  let calls = 0
  const sentPayloads = []
  const fakeClient = {
    im: {
      message: {
        create: async (p) => {
          calls += 1
          const body = JSON.parse(p.data.content)
          sentPayloads.push(body)
          if (body.schema === '2.0') {
            const err = new Error('bad 2.0 table')
            err.response = { data: { code: 200621, msg: 'invalid card schema' } }
            throw err
          }
          return { data: { message_id: `om_fb_${calls}` } }
        },
      },
    },
  }
  const bridge = new LarkBridge({ client: fakeClient })
  const id = await bridge.sendFinal('oc_1', '| a | b |\n|---|---|\n| 1 | 2 |', 'g4n')
  assert.equal(id, 'om_fb_2')
  assert.equal(sentPayloads.length, 2)
  assert.equal(sentPayloads[0].schema, '2.0')
  assert.equal(sentPayloads[1].schema, undefined, '降级为极简 1.0 卡重发成功')
  assert.equal(sentPayloads[1].header.template, 'green')
  assert.equal(sentPayloads[1].header.title.content, 'Done · g4n')
})

test('全部系统卡与交互卡均为 Schema 2.0 且 sessionsCard 支持翻页与边界禁用', () => {
  const fakeSession = {
    configOptions: [
      {
        id: 'model',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        ],
      },
      { id: 'thought_level', currentValue: 'xhigh' },
    ],
    models: {
      availableModels: [
        { modelId: 'gemini-4-neon-low' },
        { modelId: 'gemini-4-neon-high' },
        { modelId: 'gemini-4-neon-xhigh' },
      ],
    },
  }

  for (const card of [
    errorCard({ body: 'err' }),
    lockedCard({ title: 'done', body: 'ok' }),
    noticeCard({ title: 'help', body: 'hi', fields: [{ label: 'k', value: 'v' }] }),
    approvalCard({ command: 'rm -rf /tmp/x', requestId: '42', toolName: 'run_command', reason: 'rm' }),
    configCard({ session: fakeSession }),
    effortCard({ session: fakeSession, currentId: 'gemini-4-neon' }),
    statusCard({ title: '测试会话', sessionId: 'abcdef1234', alias: 'g4n', model: 'Gemini 4 Neon', effort: 'XHigh', contextUsage: { used: 50000, size: 1000000 } }),
    quotaCard({ quota: { groups: [{ name: 'Gemini', buckets: [{ window: 'weekly', remaining: 0.8 }] }] }, contextUsage: { used: 50000, size: 1000000 } }),
  ]) {
    assert.equal(card.schema, '2.0')
    assert.ok(Array.isArray(card.body?.elements) && card.body.elements.length > 0)
  }

  const many = Array.from({ length: 12 }, (_, i) => ({
    sessionId: `sid-${i}`,
    title: `会话 ${i}`,
    updatedAt: '2026-12-03T20:00:00Z',
  }))
  const p1 = sessionsCard({ sessions: many, currentId: 'sid-0', page: 1, token: 'tok1' })
  assert.equal(p1.schema, '2.0')
  const pager1 = p1.body.elements.find((e) => e.tag === 'column_set')
  assert.equal(pager1.columns[0].elements[0].disabled, true, '第 1 页上一页禁用')
  assert.equal(pager1.columns[1].elements[0].disabled, false, '第 1 页下一页可点')

  const p2 = sessionsCard({ sessions: many, currentId: 'sid-0', page: 2, token: 'tok1' })
  const pager2 = p2.body.elements.find((e) => e.tag === 'column_set')
  assert.equal(pager2.columns[0].elements[0].disabled, false, '第 2 页上一页可点')
  assert.equal(pager2.columns[1].elements[0].disabled, true, '末页下一页禁用')
})

test('parseCardAction 兼容 2.0 嵌套 event/context 与字符串 value', () => {
  const a = parseCardAction({
    event: {
      operator: { open_id: 'ou_1' },
      context: { open_chat_id: 'oc_1', open_message_id: 'om_1' },
      action: { value: JSON.stringify({ act: 'cfg', id: 'model', v: 'gemini-4-neon' }) },
    },
  })
  assert.equal(a.openId, 'ou_1')
  assert.equal(a.chatId, 'oc_1')
  assert.equal(a.messageId, 'om_1')
  assert.deepEqual(a.value, { act: 'cfg', id: 'model', v: 'gemini-4-neon' })
})

test('fmtReset 过滤 Unix 纪元占位时间并正常格式化有效恢复时间', () => {
  assert.equal(fmtReset('1970-01-01T00:00:00Z'), '')
  assert.equal(fmtReset(''), '')
  assert.equal(fmtReset('not-a-date'), '')
  assert.match(fmtReset('2026-12-10T04:45:12Z'), /^(今天 |\d{2}-\d{2} )\d{2}:\d{2}$/)
})

test('quotaCard 用原生 linearProgress 进度条按 5h→周 顺序展示并区分三档色值', () => {
  const card = quotaCard({
    tier: 'Google AI Pro',
    contextUsage: { used: 120000, size: 1000000 },
    quota: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { window: 'weekly', remaining: 0.915, reset: '2026-12-10T04:45:12Z' },
            { window: '5h', remaining: 0.22, reset: '2026-12-03T14:45:12Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { window: 'weekly', remaining: 0.08, reset: '' },
            { window: '5h', remaining: 1, reset: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  })

  assert.equal(card.schema, '2.0')
  const charts = card.body.elements.filter((e) => e.tag === 'chart')
  assert.equal(charts.length, 4)

  // 第 1 组：5h(22% 橙) 在 weekly(91.5% 绿) 前面
  assert.equal(charts[0].height, '20px')
  assert.equal(charts[0].preview, false)
  assert.equal(charts[0].chart_spec.type, 'linearProgress')
  assert.equal(charts[0].chart_spec.data[0].values[0].value, 0.22)
  assert.deepEqual(charts[0].chart_spec.color, ['#FF8800'])
  assert.equal(charts[0].chart_spec.axes[1].min, 0)
  assert.equal(charts[0].chart_spec.axes[1].max, 1)

  assert.equal(charts[1].chart_spec.data[0].values[0].value, 0.915)
  assert.deepEqual(charts[1].chart_spec.color, ['#2EA121'])

  // 第 2 组：5h(100% 满额，不显示 01-01 恢复) 在 weekly(8% 红，无恢复时间右列空) 前面
  assert.equal(charts[2].chart_spec.data[0].values[0].value, 1)
  assert.deepEqual(charts[2].chart_spec.color, ['#2EA121'])
  assert.equal(charts[3].chart_spec.data[0].values[0].value, 0.08)
  assert.deepEqual(charts[3].chart_spec.color, ['#F54A45'])

  const bucketHeaders = card.body.elements.filter(
    (e) => e.tag === 'column_set' && e.columns?.[0]?.elements?.[0]?.tag === 'markdown',
  )
  assert.equal(bucketHeaders.length, 4)
  assert.match(bucketHeaders[0].columns[0].elements[0].content, /5 小时.*22\.0%/)
  assert.match(bucketHeaders[1].columns[0].elements[0].content, /周额度.*91\.5%/)
  assert.match(bucketHeaders[2].columns[0].elements[0].content, /5 小时.*100%/)
  assert.match(bucketHeaders[2].columns[1].elements[0].content, /满额/)
  assert.doesNotMatch(bucketHeaders[2].columns[1].elements[0].content, /01-01/)
  assert.deepEqual(bucketHeaders[3].columns[1].elements, [])
})

test('模型与 effort 继承解析：正常继承、不分档模型、下线模型与越界档位兜底', () => {
  const mkSession = (curModel, curEffort) => ({
    configOptions: [
      {
        id: 'model',
        currentValue: curModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        ],
      },
      { id: 'thought_level', currentValue: curEffort },
    ],
    models: {
      availableModels: [
        { modelId: 'gemini-4-neon-low' },
        { modelId: 'gemini-4-neon-medium' },
        { modelId: 'gemini-4-neon-high' },
        { modelId: 'gemini-4-neon-xhigh' },
        { modelId: 'claude-sonnet-5-5-low' },
        { modelId: 'claude-sonnet-5-5-medium' },
        { modelId: 'claude-sonnet-5-5-high' },
        { modelId: 'high-only-model-medium' },
        { modelId: 'high-only-model-high' },
        { modelId: 'high-only-model-xhigh' },
        { modelId: 'gap-model-low' },
        { modelId: 'gap-model-high' },
        { modelId: 'gemini-pro-orchestrator-neon' },
      ],
    },
  })

  // currentEffort 对不分档模型忽略残留 thought_level
  assert.equal(currentEffort(mkSession('gemini-4-neon', 'medium')), 'medium')
  assert.equal(currentEffort(mkSession('gemini-pro-orchestrator-neon', 'xhigh')), null)

  // 正常继承不同模型 + 非顶档强度
  const s1 = mkSession('gemini-4-neon', 'high')
  const m1 = resolveTargetModel(s1, 'claude-sonnet-5-5')
  assert.deepEqual(m1, { targetModel: 'claude-sonnet-5-5', needSet: true, matched: true })
  assert.equal(resolveTargetEffort(s1, m1.targetModel, 'medium', { usePreferred: m1.matched }), 'medium')

  // 继承不分档模型
  const m2 = resolveTargetModel(s1, 'gemini-pro-orchestrator-neon')
  assert.deepEqual(m2, { targetModel: 'gemini-pro-orchestrator-neon', needSet: true, matched: true })
  assert.equal(resolveTargetEffort(s1, m2.targetModel, 'high', { usePreferred: m2.matched }), null)

  // 旧模型已下线：回退默认模型时仍优先继承原档位；显式 usePreferred=false 才退回最高档
  const m3 = resolveTargetModel(s1, 'retired-model-x')
  assert.deepEqual(m3, { targetModel: 'gemini-4-neon', needSet: false, matched: false })
  assert.equal(resolveTargetEffort(s1, m3.targetModel, 'low'), 'low')
  assert.equal(resolveTargetEffort(s1, m3.targetModel, 'low', { usePreferred: false }), 'xhigh')

  // 目标模型不支持原档位：切到最相近的档位（超上限、低下限、跳档同距取较低档）
  assert.equal(resolveTargetEffort(s1, 'claude-sonnet-5-5', 'xhigh'), 'high')
  assert.equal(resolveTargetEffort(s1, 'claude-sonnet-5-5', 'max'), 'high')
  assert.equal(resolveTargetEffort(s1, 'high-only-model', 'low'), 'medium')
  assert.equal(resolveTargetEffort(s1, 'gap-model', 'medium'), 'low')
  assert.equal(resolveTargetEffort(s1, 'gap-model', 'xhigh'), 'high')

  // 无偏好：保持默认模型并选最高档
  const m4 = resolveTargetModel(s1, null)
  assert.deepEqual(m4, { targetModel: 'gemini-4-neon', needSet: false, matched: true })
  assert.equal(resolveTargetEffort(s1, m4.targetModel, null, { usePreferred: m4.matched }), 'xhigh')
})

test('compactDoneCard 正确展示压缩前后对比与延迟刷新文案', () => {
  const diff = compactDoneCard({
    elapsedSec: '56.0',
    beforeUsage: { used: 290438, size: 1000000 },
    afterUsage: { used: 19137, size: 1000000 },
  })
  assert.equal(diff.header.title.content, '上下文已压缩')
  assert.equal(diff.header.template, 'green')
  assert.match(diff.body.elements[0].content, /用时 56\.0s/)
  assert.match(diff.body.elements[0].content, /290K \(29%\) → 19K \(2%\)/)

  const unchanged = compactDoneCard({
    elapsedSec: '12.3',
    beforeUsage: { used: 290438, size: 1000000 },
    afterUsage: { used: 290438, size: 1000000 },
  })
  assert.match(unchanged.body.elements[0].content, /用时 12\.3s/)
  assert.match(unchanged.body.elements[0].content, /下一轮对话刷新/)

  const afterOnly = compactDoneCard({
    elapsedSec: '8.5',
    beforeUsage: null,
    afterUsage: { used: 20000, size: 1000000 },
  })
  assert.match(afterOnly.body.elements[0].content, /20K \/ 1000K \(2%\)/)
})

test('groupModels 按系列分组、兼容原生分组 options 并修齐 gemini-pro-orchestrator 别名', () => {
  const realOptions = [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
    { value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { value: 'gpt-5-4', name: 'GPT-5.4' },
    { value: 'deepseek-r2', name: 'DeepSeek R2' },
  ]
  const groups = groupModels(realOptions, 'claude-opus-5-5')
  assert.deepEqual(groups.map((g) => [g.key, g.items.length, g.hasCurrent]), [
    ['gemini', 3, false],
    ['orchestrator', 3, false],
    ['claude', 2, true],
    ['gpt', 1, false],
    ['other', 1, false],
  ])

  const nested = flattenModelOptions([
    { group: 'g', name: 'Google', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  ])
  assert.deepEqual(nested.map((o) => o.value), ['gemini-4-neon', 'claude-opus-5-5'])

  assert.equal(modelAliasById('gemini-pro-orchestrator'), 'orch-c')
  assert.deepEqual(parseModelOverride('/orch-c 规划一下'), {
    alias: 'orch-c',
    modelId: 'gemini-pro-orchestrator',
    body: '规划一下',
  })
})

test('configCard 宽版分组、单列全宽按钮防截断，超过 12 个模型自动折叠非当前组', () => {
  const real8 = [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
    { value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  ]
  const card = configCard({
    session: {
      configOptions: [
        { id: 'model', currentValue: 'gemini-4-neon', options: real8 },
        { id: 'thought_level', currentValue: 'high' },
      ],
      models: {
        availableModels: [
          { modelId: 'gemini-4-neon-high' },
          { modelId: 'gemini-4-neon-xhigh' },
        ],
      },
    },
  })

  assert.equal(card.schema, '2.0')
  assert.equal(card.config.width_mode, 'fill')
  assert.equal(card.header.text_tag_list[0].text.content, '8 个模型')
  assert.equal(card.body.elements.some((e) => e.tag === 'column_set'), false, '不再使用两列挤压按钮')
  assert.equal(card.body.elements.some((e) => e.tag === 'collapsible_panel'), false, '≤12 模型直接展开')

  const mds = card.body.elements.filter((e) => e.tag === 'markdown').map((e) => e.content)
  assert.ok(mds.some((c) => c.includes('**Gemini**') && c.includes('3 个')))
  assert.ok(mds.some((c) => c.includes('**Orchestrator**') && c.includes('3 个')))
  assert.ok(mds.some((c) => c.includes('**Claude**') && c.includes('2 个')))

  const modelBtns = card.body.elements.filter(
    (e) => e.tag === 'button' && e.behaviors?.[0]?.value?.act === 'cfg',
  )
  assert.equal(modelBtns.length, 8)
  assert.equal(new Set(modelBtns.map((b) => b.element_id)).size, 8, '按钮 element_id 全部唯一')
  for (const b of modelBtns) {
    assert.equal(b.width, 'fill')
  }
  assert.equal(modelBtns[0].type, 'primary_filled')
  assert.equal(modelBtns[0].text.content, '* Gemini 4 Neon · /g4n')
  assert.equal(modelBtns[4].text.content, 'Orchestrator (Carbon) · /orch-c')

  // 超过 12 个模型：自动切折叠面板，仅当前模型所在组默认展开
  const many14 = [
    ...real8,
    { value: 'gemini-4-flash', name: 'Gemini 4 Flash' },
    { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
    { value: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
    { value: 'gpt-5-4', name: 'GPT-5.4' },
    { value: 'gpt-5-4-mini', name: 'GPT-5.4 Mini' },
    { value: 'o3-pro', name: 'o3 Pro' },
  ]
  const bigCard = configCard({
    session: {
      configOptions: [{ id: 'model', currentValue: 'gpt-5-4', options: many14 }],
      models: { availableModels: [] },
    },
  })
  const panels = bigCard.body.elements.filter((e) => e.tag === 'collapsible_panel')
  assert.equal(panels.length, 4)
  assert.deepEqual(
    panels.map((p) => p.expanded),
    [false, false, false, true],
    '仅当前模型所在的 GPT 组默认展开',
  )
  const gptButtons = panels[3].elements
  assert.equal(gptButtons[0].type, 'primary_filled')
  assert.equal(gptButtons[0].text.content, '* GPT-5.4', '无别名的模型不强拼假别名')
  assert.equal(gptButtons[0].width, 'fill')
})

test('autoReview 元数据提取与审批卡透出', () => {
  assert.equal(extractAutoReview(null), null)
  assert.equal(extractAutoReview({ _meta: { antigravity: { autoReview: false } } }), null)

  const fromParams = extractAutoReview({
    _meta: { antigravity: { autoReview: { decision: 'escalate', trigger: 'sensitive_path' } } },
  })
  assert.deepEqual(fromParams, { decision: 'escalate', trigger: 'sensitive_path' })
  assert.equal(formatAutoReviewReason(fromParams), 'sensitive_path / escalate')

  const fromToolCall = extractAutoReview({
    toolCall: { _meta: { antigravity: { autoReview: { reason: 'Matches `.env` rule\nline2' } } } },
  })
  assert.equal(formatAutoReviewReason(fromToolCall), 'Matches .env rule line2')
  assert.equal(formatAutoReviewReason({ customFlag: 'hook_x' }), '{"customFlag":"hook_x"}')

  const withAuto = approvalCard({
    command: 'rm -rf /tmp/a',
    requestId: '99',
    toolName: 'run_command',
    reason: 'rm',
    autoReviewReason: formatAutoReviewReason(fromParams),
  })
  assert.ok(withAuto.body.elements[0].content.includes('AGY 升级：`sensitive_path / escalate`'))

  const withoutAuto = approvalCard({
    command: 'rm -rf /tmp/a',
    requestId: '100',
    toolName: 'run_command',
    reason: 'rm',
  })
  assert.ok(!withoutAuto.body.elements[0].content.includes('AGY 升级'))
})
