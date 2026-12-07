// 出站发文件测试：
//   node test/outbound-smoke.mjs        纯本地单测（MCP 协议 + LarkBridge.sendFile mock）
//   node test/outbound-smoke.mjs --e2e  加测真实 agy 连接本地 MCP 并验证多会话 chatId 隔离
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { OutboundMcpServer } from '../src/outbound-mcp.js'
import { LarkBridge } from '../src/lark.js'
import { AcpClient } from '../src/acp-client.js'

const WITH_E2E = process.argv.includes('--e2e')
const work = mkdtempSync(join(tmpdir(), 'agy-outbound-test-'))

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`✓ ${name}`)
}

async function rpc(url, headers, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null }
}

try {
  // ---------- 1. OutboundMcpServer 协议与路由 ----------
  const calls = []
  const mcp = new OutboundMcpServer({
    sendFile: async (chatId, filePath, opts) => {
      calls.push({ chatId, filePath, opts })
      if (String(filePath).includes('fail')) throw new Error('模拟失败')
      return `已发送到 ${chatId}: ${filePath}`
    },
  })
  const { port } = await mcp.start()
  assert.ok(port > 0, '应绑定随机端口')

  const cfgA = mcp.mcpServerFor('oc_chat_A')
  const cfgB = mcp.mcpServerFor('oc_chat_B')

  await test('无鉴权返回 401', async () => {
    const r = await rpc(cfgA.url, {}, { jsonrpc: '2.0', id: 1, method: 'ping' })
    assert.equal(r.status, 401)
  })

  await test('GET 返回 405，DELETE 返回 204', async () => {
    const g = await fetch(cfgA.url, { method: 'GET', headers: cfgA.headers })
    assert.equal(g.status, 405)
    const d = await fetch(cfgA.url, { method: 'DELETE', headers: cfgA.headers })
    assert.equal(d.status, 204)
  })

  await test('MCP 握手与 tools/list 正常返回 send_file', async () => {
    const init = await rpc(cfgA.url, cfgA.headers, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    })
    assert.equal(init.status, 200)
    assert.equal(init.json.result.protocolVersion, '2025-06-18')
    assert.ok(init.headers.get('mcp-session-id'))

    const notif = await rpc(cfgA.url, cfgA.headers, { jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(notif.status, 202)

    const list = await rpc(cfgA.url, cfgA.headers, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.equal(list.status, 200)
    assert.equal(list.json.result.tools.length, 1)
    assert.equal(list.json.result.tools[0].name, 'send_file')
  })

  await test('tools/call 按 URL 的 chatId 精准隔离投递', async () => {
    const rA = await rpc(cfgA.url, cfgA.headers, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'send_file', arguments: { file_path: '/tmp/a.html' } },
    })
    const rB = await rpc(cfgB.url, cfgB.headers, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'send_file', arguments: { file_path: '/tmp/b.png', voice: false } },
    })
    assert.equal(rA.json.result.isError, false)
    assert.equal(rB.json.result.isError, false)
    assert.equal(calls[0].chatId, 'oc_chat_A')
    assert.equal(calls[1].chatId, 'oc_chat_B')
  })

  await test('sendFile 异常返回 isError=true 不抛 500', async () => {
    const r = await rpc(cfgA.url, cfgA.headers, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'send_file', arguments: { file_path: '/tmp/fail.html' } },
    })
    assert.equal(r.status, 200)
    assert.equal(r.json.result.isError, true)
    assert.match(r.json.result.content[0].text, /模拟失败/)
  })

  // ---------- 2. LarkBridge.sendFile 校验与发送分支 ----------
  const sent = []
  const fakeClient = {
    im: {
      image: {
        create: async (p) => {
          p.data?.image?.on?.('error', () => {})
          p.data?.image?.destroy?.()
          sent.push({ api: 'image.create', data: p.data })
          return { image_key: 'img_k_1' }
        },
      },
      file: {
        create: async (p) => {
          p.data?.file?.on?.('error', () => {})
          p.data?.file?.destroy?.()
          sent.push({ api: 'file.create', file_type: p.data.file_type, file_name: p.data.file_name })
          return { file_key: 'file_k_1' }
        },
      },
      message: {
        create: async (p) => {
          sent.push({ api: 'message.create', receive_id: p.data.receive_id, msg_type: p.data.msg_type, content: JSON.parse(p.data.content) })
          return { data: { message_id: `om_${sent.length}` } }
        },
      },
    },
  }
  const bridge = new LarkBridge({ client: fakeClient })

  const htmlFile = join(work, 'hello.html')
  const pngFile = join(work, 'pic.png')
  const opusFile = join(work, 'note.opus')
  const emptyFile = join(work, 'empty.txt')
  writeFileSync(htmlFile, '<!doctype html><title>Hi</title><h1>Hi</h1>')
  writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  writeFileSync(opusFile, Buffer.from('OggS-fake-opus'))
  writeFileSync(emptyFile, '')

  await test('LarkBridge.sendFile 拒绝不存在、空文件、目录', async () => {
    await assert.rejects(() => bridge.sendFile('oc_1', join(work, 'nope.html')), /文件不存在/)
    await assert.rejects(() => bridge.sendFile('oc_1', emptyFile), /文件为空/)
    await assert.rejects(() => bridge.sendFile('oc_1', work), /不是普通文件/)
  })

  await test('LarkBridge.sendFile 普通 HTML 走 file.create + msg_type=file', async () => {
    sent.length = 0
    const res = await bridge.sendFile('oc_1', htmlFile)
    assert.match(res, /文件已发送.*hello\.html/)
    assert.equal(sent[0].api, 'file.create')
    assert.equal(sent[0].file_type, 'stream')
    assert.equal(sent[1].msg_type, 'file')
    assert.equal(sent[1].content.file_key, 'file_k_1')
  })

  await test('LarkBridge.sendFile 图片走 image.create + msg_type=image', async () => {
    sent.length = 0
    const res = await bridge.sendFile('oc_1', pngFile)
    assert.match(res, /图片已发送.*pic\.png/)
    assert.equal(sent[0].api, 'image.create')
    assert.equal(sent[1].msg_type, 'image')
    assert.equal(sent[1].content.image_key, 'img_k_1')
  })

  await test('LarkBridge.sendFile 语音 voice=true + text 走 audio 并补发文字', async () => {
    sent.length = 0
    const res = await bridge.sendFile('oc_1', opusFile, { voice: true, text: '你好世界' })
    assert.match(res, /语音已发送并附文字/)
    assert.equal(sent[0].file_type, 'opus')
    assert.equal(sent[1].msg_type, 'audio')
    assert.equal(sent[2].msg_type, 'text')
    assert.equal(sent[2].content.text, '你好世界')
  })

  // ---------- 3. 可选 E2E：真实 agy 调本地 MCP + 两会话隔离验证 ----------
  if (WITH_E2E) {
    calls.length = 0
    const permNames = []
    const client = new AcpClient({ bin: process.env.AGY_BIN || 'agy' })
    client.on('clientRequest', (msg) => {
      if (msg.method === 'session/request_permission') {
        const name = msg.params?.toolCall?.name || ''
        permNames.push(name)
        client.respond(msg.id, { outcome: { outcome: 'selected', optionId: 'allow' } })
      } else {
        client.respondError(msg.id, -32601, 'unsupported')
      }
    })
    client.start()
    await client.initialize()

    const sA = await client.newSession({ cwd: homedir(), mcpServers: [cfgA] })
    const sB = await client.newSession({ cwd: homedir(), mcpServers: [cfgB] })

    await test('E2E: 会话 A 调用 send_file 命中 oc_chat_A', async () => {
      await client.prompt(sA.sessionId, `请调用飞书发送文件工具把 ${htmlFile} 发给我，不要做别的。`, { timeout: 120000 })
      const hitA = calls.find((c) => c.chatId === 'oc_chat_A' && c.filePath === htmlFile)
      assert.ok(hitA, `期望命中 oc_chat_A，实际 calls=${JSON.stringify(calls)}`)
    })

    await test('E2E: 会话 B 调用 send_file 命中 oc_chat_B（不与 A 串）', async () => {
      const before = calls.length
      await client.prompt(sB.sessionId, `请调用飞书发送文件工具把 ${pngFile} 发给我，不要做别的。`, { timeout: 120000 })
      const after = calls.slice(before)
      const hitB = after.find((c) => c.chatId === 'oc_chat_B' && c.filePath === pngFile)
      assert.ok(hitB, `期望命中 oc_chat_B，实际新增 calls=${JSON.stringify(after)}`)
    })

    console.log('E2E permission toolCall names:', permNames)
    client.close()
  }

  await mcp.close()
  console.log(`\n全部通过 (${passed} 项)`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
