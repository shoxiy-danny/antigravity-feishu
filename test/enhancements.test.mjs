import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatScheduler } from '../src/turn-queue.js'
import { parseModelOverride, modelNameById, modelAliasById } from '../src/models.js'
import { flattenPost, extractReplyText, LarkBridge } from '../src/lark.js'
import { inboxPath } from '../src/inbound.js'
import { formatSessionTime } from '../src/cards.js'
import { quotaHintForModel, formatQuotaTag } from '../src/usage.js'
import { OutboundMcpServer } from '../src/outbound-mcp.js'
import { toolDisplayName, detailOf } from '../src/progress.js'
import { TranscribeMcpClient, isLoopbackUrl } from '../src/transcribe.js'
import { loadConfig } from '../src/config.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('parseModelOverride 解析单轮临时模型指令且不误伤常规斜杠命令', () => {
  assert.deepEqual(parseModelOverride('/opus 帮我审核方案'), {
    alias: 'opus',
    modelId: 'claude-opus-5-5',
    body: '帮我审核方案',
  })
  assert.deepEqual(parseModelOverride('/OPUS\n第一行\n第二行'), {
    alias: 'opus',
    modelId: 'claude-opus-5-5',
    body: '第一行\n第二行',
  })
  assert.deepEqual(parseModelOverride('/orch-n 拆解任务'), {
    alias: 'orch-n',
    modelId: 'gemini-pro-orchestrator-neon',
    body: '拆解任务',
  })
  assert.deepEqual(parseModelOverride('/sonnet'), {
    alias: 'sonnet',
    modelId: 'claude-sonnet-5-5',
    body: '',
  })
  assert.equal(parseModelOverride('/opus-foo 123'), null)
  assert.equal(parseModelOverride('/clear'), null)
  assert.equal(parseModelOverride('/bye'), null)
  assert.equal(parseModelOverride('普通消息 /opus'), null)
  assert.equal(modelNameById('claude-opus-5-5'), 'Claude Opus 5.5')
  assert.equal(modelAliasById('gemini-4-carbon'), 'g4c')
})

test('createChatScheduler：纯文字零延迟、连发多图聚合、补文字立即发、纯图后补 /opus 合并', async () => {
  const dispatched = []
  const scheduler = createChatScheduler({
    burstWaitMs: 60,
    maxBurstMs: 200,
    onDispatch: async (chatId, batch) => {
      dispatched.push({ chatId, batch })
    },
  })

  // 纯文字零延迟
  const r0 = scheduler.enqueue('c1', { text: '你好', blocks: [], override: null, hasAttachment: false })
  assert.equal(r0.status, 'dispatched')
  await sleep(15)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].batch.text, '你好')

  // 连发两张图后紧跟文字，自动合并成一轮且立刻发射
  const r1 = scheduler.enqueue('c2', { text: '', blocks: [{ type: 'image', data: '1' }], override: null, hasAttachment: true })
  assert.equal(r1.status, 'buffering')
  scheduler.enqueue('c2', { text: '', blocks: [{ type: 'image', data: '2' }], override: null, hasAttachment: true })
  const r3 = scheduler.enqueue('c2', { text: '对比这两张', blocks: [], override: null, hasAttachment: false })
  assert.equal(r3.status, 'dispatched')
  await sleep(15)
  assert.equal(dispatched.length, 2)
  assert.equal(dispatched[1].batch.text, '对比这两张')
  assert.equal(dispatched[1].batch.blocks.length, 2)

  // 纯图缓冲期紧跟 /opus 说明：并入同一批交给临时模型
  scheduler.enqueue('c3', { text: '', blocks: [{ type: 'image', data: '3' }], override: null, hasAttachment: true })
  scheduler.enqueue('c3', {
    text: '审下这张图',
    blocks: [],
    override: { alias: 'opus', modelId: 'claude-opus-5-5' },
    hasAttachment: false,
  })
  await sleep(15)
  assert.equal(dispatched.length, 3)
  assert.equal(dispatched[2].batch.override?.alias, 'opus')
  assert.equal(dispatched[2].batch.blocks.length, 1)
  assert.equal(dispatched[2].batch.text, '审下这张图')
})

test('createChatScheduler：运行中排队自动合并普通消息、独立排 /opus、cancel 清空队列', async () => {
  const dispatched = []
  const queued = []
  let releaseFirst
  const firstGate = new Promise((r) => { releaseFirst = r })
  const scheduler = createChatScheduler({
    burstWaitMs: 40,
    onDispatch: async (chatId, batch) => {
      dispatched.push(batch)
      if (dispatched.length === 1) await firstGate
    },
    onQueued: (chatId, size) => queued.push({ chatId, size }),
  })

  scheduler.enqueue('c1', { text: '第一轮', blocks: [], override: null, hasAttachment: false })
  assert.equal(scheduler.isBusy('c1'), true)

  // 连续两条普通追问 + 一条 /opus 追问排队
  scheduler.enqueue('c1', { text: '补充A', blocks: [], override: null, hasAttachment: false })
  scheduler.enqueue('c1', { text: '补充B', blocks: [], override: null, hasAttachment: false })
  scheduler.enqueue('c1', {
    text: '深度审查',
    blocks: [],
    override: { alias: 'opus', modelId: 'claude-opus-5-5' },
    hasAttachment: false,
  })
  assert.equal(queued.length, 3)
  assert.equal(scheduler.pendingCount('c1'), 3)

  releaseFirst()
  await sleep(30)
  // 第 2 轮把补充 A+B 合并，第 3 轮单独跑 /opus
  assert.equal(dispatched.length, 3)
  assert.equal(dispatched[1].text, '补充A\n\n补充B')
  assert.equal(dispatched[1].override, null)
  assert.equal(dispatched[2].text, '深度审查')
  assert.equal(dispatched[2].override?.alias, 'opus')

  // cancel 清空缓冲中的附件
  scheduler.enqueue('c2', { text: '', blocks: [{ type: 'image', data: 'x' }], override: null, hasAttachment: true })
  assert.equal(scheduler.cancel('c2'), 1)
  await sleep(60)
  assert.equal(dispatched.length, 3)
})

test('createChatScheduler：运行中插话优先走 onSteer，支持多图聚合与 /opus/独立命令/不可插话退回排队', async () => {
  const dispatched = []
  const steered = []
  const queued = []
  let releaseFirst
  let allowSteer = true
  let steerReturns = true
  const firstGate = new Promise((r) => { releaseFirst = r })

  const scheduler = createChatScheduler({
    burstWaitMs: 40,
    maxBurstMs: 120,
    onDispatch: async (chatId, batch) => {
      dispatched.push(batch)
      if (dispatched.length === 1) await firstGate
    },
    canSteer: () => allowSteer,
    onSteer: (chatId, batch) => {
      if (!steerReturns) return false
      steered.push({ chatId, batch })
      return true
    },
    onQueued: (chatId, size, item) => queued.push({ chatId, size, item }),
  })

  scheduler.enqueue('c1', { text: '主任务', blocks: [], override: null, hasAttachment: false })
  assert.equal(scheduler.isBusy('c1'), true)

  // 1. 纯文字立即插话，不进排队
  const s1 = scheduler.enqueue('c1', { text: '插话一', blocks: [], override: null, hasAttachment: false })
  assert.equal(s1.status, 'steered')
  assert.equal(steered.length, 1)
  assert.equal(steered[0].batch.text, '插话一')
  assert.equal(queued.length, 0)

  // 2. 运行中连发多图 + 文字说明：短窗合并后一次插话
  const b1 = scheduler.enqueue('c1', { text: '', blocks: [{ type: 'image', data: 'i1' }], override: null, hasAttachment: true })
  assert.equal(b1.status, 'buffering')
  scheduler.enqueue('c1', { text: '', blocks: [{ type: 'image', data: 'i2' }], override: null, hasAttachment: true })
  const s2 = scheduler.enqueue('c1', { text: '按这两张图改', blocks: [], override: null, hasAttachment: false })
  assert.equal(s2.status, 'steered')
  assert.equal(steered.length, 2)
  assert.equal(steered[1].batch.text, '按这两张图改')
  assert.equal(steered[1].batch.blocks.length, 2)

  // 3. 运行中纯图缓冲期紧跟 /opus：合并后退回排队，不走插话
  scheduler.enqueue('c1', { text: '', blocks: [{ type: 'image', data: 'i3' }], override: null, hasAttachment: true })
  const q1 = scheduler.enqueue('c1', {
    text: '用 opus 审图',
    blocks: [],
    override: { alias: 'opus', modelId: 'claude-opus-5-5' },
    hasAttachment: false,
  })
  assert.equal(q1.status, 'queued')
  assert.equal(steered.length, 2)
  assert.equal(queued.length, 1)

  // 4. 独立斜杠命令（如 /compact）退回排队且不与后续普通排队合并
  const q2 = scheduler.enqueue('c1', { text: '/compact', blocks: [], override: null, standalone: true, hasAttachment: false })
  assert.equal(q2.status, 'queued')

  // 5. canSteer=false（如审批/提问卡挂起）时退回排队
  allowSteer = false
  const q3 = scheduler.enqueue('c1', { text: '挂起期间补一句', blocks: [], override: null, hasAttachment: false })
  assert.equal(q3.status, 'queued')

  // 6. onSteer 返回 false（刚离场竞态）时兜底退回排队不丢消息
  allowSteer = true
  steerReturns = false
  const q4 = scheduler.enqueue('c1', { text: '竞态兜底', blocks: [], override: null, hasAttachment: false })
  assert.equal(q4.status, 'queued')

  releaseFirst()
  await sleep(30)
  // 依次弹出：第2轮合并的图+/opus、第3轮独立 /compact、第4轮合并的两条普通排队消息
  assert.equal(dispatched.length, 4)
  assert.equal(dispatched[1].override?.alias, 'opus')
  assert.equal(dispatched[1].blocks.length, 1)
  assert.equal(dispatched[1].text, '用 opus 审图')
  assert.equal(dispatched[2].text, '/compact')
  assert.equal(dispatched[2].standalone, true)
  assert.equal(dispatched[3].text, '挂起期间补一句\n\n竞态兜底')
})

test('flattenPost 兼容多语言包裹并提取富文本中的图片与文件', () => {
  const flat = flattenPost({
    zh_cn: {
      title: '标题',
      files: [
        { file_key: 'fk_top', file_name: 'report.pdf' },
        { file_key: 'fk_dir', file_name: 'folder', is_folder: true },
      ],
      content: [
        [
          { tag: 'text', text: '请看 ' },
          { tag: 'at', user_name: '测试Bot' },
          { tag: 'img', image_key: 'img_1' },
          { tag: 'file', file_key: 'fk_inline', file_name: 'a.txt' },
        ],
      ],
    },
  })
  assert.match(flat.text, /标题/)
  assert.match(flat.text, /@测试Bot/)
  assert.deepEqual(flat.images, ['img_1'])
  assert.deepEqual(flat.files, [
    { fileKey: 'fk_top', name: 'report.pdf' },
    { fileKey: 'fk_inline', name: 'a.txt' },
  ])
})

test('extractReplyText、getMessageText 缓存与降级、buzz 成败返回', async () => {
  assert.equal(extractReplyText({ msg_type: 'text', body: { content: JSON.stringify({ text: '原话内容' }) } }), '原话内容')
  assert.match(
    extractReplyText({
      msg_type: 'interactive',
      body: { content: JSON.stringify({ title: 'Done · g4n', elements: [[{ tag: 'text', text: '卡片结论' }]] }) },
    }),
    /Done · g4n[\s\S]*卡片结论/,
  )

  let getCalls = 0
  let urgentShouldFail = false
  const fakeClient = {
    im: {
      message: {
        create: async () => ({ data: { message_id: 'om_sent_1' } }),
        get: async ({ path }) => {
          getCalls += 1
          if (path.message_id === 'om_err') throw new Error('no perm')
          return { data: { items: [{ msg_type: 'text', body: { content: JSON.stringify({ text: '远端引用正文' }) } }] } }
        },
        urgentApp: async () => {
          if (urgentShouldFail) throw new Error('missing im:message.urgent')
          return { code: 0, data: { invalid_user_id_list: [] } }
        },
      },
    },
  }
  const bridge = new LarkBridge({ client: fakeClient })

  // 发送消息自动写本地缓存，命中不调 API
  const mid = await bridge.sendText('oc_1', '本地缓存消息')
  assert.equal(await bridge.getMessageText(mid), '本地缓存消息')
  assert.equal(getCalls, 0)

  // 未命中查一次 API，第二次命中缓存
  assert.equal(await bridge.getMessageText('om_remote'), '远端引用正文')
  assert.equal(await bridge.getMessageText('om_remote'), '远端引用正文')
  assert.equal(getCalls, 1)

  // 查询失败静默返回空串
  assert.equal(await bridge.getMessageText('om_err'), '')

  // buzz 成功与缺权限降级
  const ok = await bridge.buzz('oc_1', 'ou_1', '跑完了')
  assert.equal(ok.ok, true)
  urgentShouldFail = true
  const fail = await bridge.buzz('oc_1', 'ou_1', '跑完了')
  assert.equal(fail.ok, false)
  assert.match(fail.reason, /missing im:message\.urgent/)
})

test('inboxPath 按 chatId 隔离目录，formatSessionTime 转本机可读时间', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-inbox-test-'))
  try {
    const pA = inboxPath(dir, 'om_123456', 'a.png', '.png', 'oc_chatA')
    const pB = inboxPath(dir, 'om_123456', 'a.png', '.png', 'oc_chatB')
    assert.ok(pA.includes('/oc_chatA/'))
    assert.ok(pB.includes('/oc_chatB/'))
    assert.notEqual(pA, pB)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const now = new Date('2026-12-03T15:00:00Z').getTime()
  assert.equal(formatSessionTime('2026-12-03T14:59:40Z', now), '刚刚')
  assert.equal(formatSessionTime('2026-12-03T14:45:00Z', now), '15m前')
  assert.match(formatSessionTime('2026-12-03T10:00:00Z', now), /^今天 \d{2}:\d{2}$/)
  assert.match(formatSessionTime('2026-12-02T10:00:00Z', now), /^昨天 \d{2}:\d{2}$/)
})

test('quotaHintForModel 在本组低额时生成跨组切换提示', () => {
  const quota = {
    groups: [
      {
        name: 'Gemini Models',
        buckets: [
          { window: '5h', remaining: 0.08, reset: '2026-12-03T16:00:00Z' },
          { window: 'weekly', remaining: 0.72, reset: '2026-12-10T04:00:00Z' },
        ],
      },
      {
        name: 'Claude and GPT models',
        buckets: [
          { window: '5h', remaining: 1, reset: '1970-01-01T00:00:00Z' },
          { window: 'weekly', remaining: 0.99, reset: '2026-12-10T04:00:00Z' },
        ],
      },
    ],
  }
  const gem = quotaHintForModel(quota, 'gemini-4-neon')
  assert.equal(gem.low, true)
  assert.match(gem.summary, /Gemini 5 小时剩余 8\.0%/)
  assert.match(gem.summary, /Claude \/ GPT 剩余 100%/)
  assert.match(gem.summary, /\/opus/)

  const claude = quotaHintForModel(quota, 'claude-opus-5-5')
  assert.equal(claude.low, false)

  // formatQuotaTag 按所属配额组输出不带括号的 5h/wk 整数百分比
  assert.equal(formatQuotaTag(quota, 'gemini-4-neon'), '5h-8% wk-72%')
  assert.equal(formatQuotaTag(quota, 'claude-opus-5-5'), '5h-100% wk-99%')
  assert.equal(formatQuotaTag(null, 'gemini-4-neon'), '')
})

test('OutboundMcpServer 暴露外设三件套并按 chatId 隔离路由 rename_session 与 buzz_user', async () => {
  const renamed = []
  const buzzed = []
  const mcp = new OutboundMcpServer({
    sendFile: async () => 'ok',
    renameSession: async (chatId, title) => {
      renamed.push({ chatId, title })
      return `已改为「${title}」`
    },
    buzzUser: async (chatId, text) => {
      buzzed.push({ chatId, text })
      return `已提醒：${text}`
    },
  })
  await mcp.start()
  try {
    const cfg = mcp.mcpServerFor('oc_demo')
    const post = async (body) => {
      const r = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...cfg.headers },
        body: JSON.stringify(body),
      })
      return r.json()
    }
    const list = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.deepEqual(list.result.tools.map((t) => t.name), ['send_file', 'rename_session', 'buzz_user'])

    const r1 = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'rename_session', arguments: { title: '改造飞书体验' } } })
    assert.equal(r1.result.isError, false)
    assert.deepEqual(renamed, [{ chatId: 'oc_demo', title: '改造飞书体验' }])

    const r2 = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'buzz_user', arguments: { text: '测试好了' } } })
    assert.equal(r2.result.isError, false)
    assert.deepEqual(buzzed, [{ chatId: 'oc_demo', text: '测试好了' }])

    assert.equal(toolDisplayName('mcp_feishu_rename_session'), 'Rename')
    assert.equal(toolDisplayName('mcp_feishu_4d581be5_buzz_user'), 'Buzz')
    assert.equal(detailOf('mcp_feishu_rename_session', { title: '短名' }), '短名')
    assert.equal(detailOf('mcp_feishu_buzz_user', { text: '跑完了' }), '跑完了')
  } finally {
    await mcp.close()
  }
})

test('TranscribeMcpClient 区分本机与远程模式：远程自动上传 /files 并携带 Bearer，loadConfig 解析通用 MCP_SERVERS_JSON', async () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:19001/mcp'), true)
  assert.equal(isLoopbackUrl('http://localhost:19001/mcp'), true)
  assert.equal(isLoopbackUrl('https://asr.example.com/voice/mcp'), false)

  const dir = mkdtempSync(join(tmpdir(), 'agy-asr-test-'))
  const audioFile = join(dir, 'sample.opus')
  writeFileSync(audioFile, Buffer.from('OggS-fake-opus'))

  const origFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers || {}, body: init.body })
    if (String(url).includes('/voice/files')) {
      return new Response(JSON.stringify({ file_id: 'u1.opus', path: '/remote/inbox/u1.opus' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const payload = JSON.parse(String(init.body || '{}'))
    if (payload.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'sid-1' },
      })
    }
    if (payload.method === 'notifications/initialized') {
      return new Response('', { status: 202 })
    }
    if (payload.method === 'tools/call') {
      assert.equal(payload.params.name, 'transcribe_audio')
      assert.equal(payload.params.arguments.file_path, '/remote/inbox/u1.opus')
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        result: { content: [{ type: 'text', text: '远程语音转写成功' }], isError: false },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }

  try {
    const cfg = loadConfig({
      envFile: {
        FEISHU_APP_ID: 'cli_a',
        FEISHU_APP_SECRET: 'sec_a',
        TRANSCRIBE_MCP_URL: 'https://asr.example.com/voice/mcp',
        TRANSCRIBE_MCP_TOKEN: 'tok-asr-demo',
        MCP_SERVERS_JSON: JSON.stringify([{ name: 'docs', type: 'http', url: 'https://mcp.example.com/mcp' }]),
      },
      env: {},
    })
    assert.equal(cfg.transcribeMcpToken, 'tok-asr-demo')
    assert.equal(cfg.extraMcpServers.length, 1)
    assert.equal(cfg.extraMcpServers[0].name, 'docs')

    const client = new TranscribeMcpClient({ url: cfg.transcribeMcpUrl, token: cfg.transcribeMcpToken })
    const text = await client.transcribe(audioFile)
    assert.equal(text, '远程语音转写成功')
    assert.equal(calls.length, 4)
    assert.equal(calls[0].url, 'https://asr.example.com/voice/files?ext=opus')
    assert.equal(calls[0].headers.authorization, 'Bearer tok-asr-demo')
    assert.equal(calls[0].headers['x-filename'], 'sample.opus')
    assert.equal(calls[1].headers.authorization, 'Bearer tok-asr-demo')
    assert.equal(calls[3].headers['mcp-session-id'], 'sid-1')
  } finally {
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('LarkBridge.editCard 遇 Axios ERR_BAD_REQUEST + 飞书 230020 频控码正确重试', async () => {
  let attempts = 0
  const client = {
    im: {
      message: {
        patch: async () => {
          attempts += 1
          if (attempts < 2) {
            const err = new Error('Request failed with status code 400')
            err.code = 'ERR_BAD_REQUEST'
            err.response = { data: { code: 230020, msg: 'Update the single messages too frequently' } }
            throw err
          }
          return { code: 0 }
        },
      },
    },
  }
  const bridge = new LarkBridge({ client })
  const ok = await bridge.editCard('om_rate_1', { schema: '2.0', body: { elements: [] } })
  assert.equal(ok, true)
  assert.equal(attempts, 2)
})

test('AcpTransport 子进程退出后可同实例重启，且 close 会 reject 挂起请求', async () => {
  const { AcpTransport } = await import('../src/acp-transport.js')
  const echoScript = [
    'process.stdin.setEncoding("utf8")',
    'let buf = ""',
    'process.stdin.on("data", (d) => {',
    '  buf += d',
    '  let i',
    '  while ((i = buf.indexOf("\\n")) >= 0) {',
    '    const line = buf.slice(0, i).trim()',
    '    buf = buf.slice(i + 1)',
    '    if (!line) continue',
    '    const m = JSON.parse(line)',
    '    if (m.method === "die") process.exit(1)',
    '    if (m.method === "ping") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { pong: true } }) + "\\n")',
    '  }',
    '})',
  ].join('\n')

  const t = new AcpTransport({ bin: process.execPath, args: ['-e', echoScript] })
  t.start()
  assert.deepEqual(await t.request('ping', {}, { timeout: 2000 }), { pong: true })

  const exitP = new Promise((r) => t.once('exit', r))
  const dieP = t.request('die', {}, { timeout: 2000 }).catch((e) => e)
  await exitP
  assert.match(String((await dieP)?.message || ''), /进程退出/)

  t.start()
  assert.deepEqual(await t.request('ping', {}, { timeout: 2000 }), { pong: true })

  const hangP = t.request('hang', {}, { timeout: 10000 }).catch((e) => e)
  t.close()
  assert.match(String((await hangP)?.message || ''), /transport 已关闭/)
})

test('createChatScheduler：附件短窗内紧跟 standalone 斜杠命令不混批', async () => {
  const batches = []
  const sched = createChatScheduler({
    burstWaitMs: 120,
    onDispatch: async (_chat, batch) => { batches.push(batch) },
  })
  sched.enqueue('c1', { text: '', blocks: [{ type: 'image' }], hasAttachment: true })
  sched.enqueue('c1', { text: '/compact', blocks: [], standalone: true, hasAttachment: false })
  await new Promise((r) => setTimeout(r, 180))
  assert.equal(batches.length, 2)
  assert.equal(batches[0].blocks.length, 1)
  assert.equal(batches[0].text, '')
  assert.equal(batches[1].text, '/compact')
  assert.equal(batches[1].blocks.length, 0)
  assert.equal(batches[1].standalone, true)
})
