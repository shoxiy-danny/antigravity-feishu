// 入站资源：把飞书发来的图片/文件/语音变成 agy 能吃的 prompt 内容块。
// agy 的 ACP 能力：image=true，audio=false，embeddedContext=true。
// 所以语音必须先转写成文字，不能直接塞给 agy。
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

// 常见图片类型按扩展名判断；飞书图片不带 mime，只能靠文件头嗅探
const IMAGE_MAGIC = [
  { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { mime: 'image/gif', bytes: [0x47, 0x49, 0x46] },
  { mime: 'image/webp', bytes: [0x52, 0x49, 0x46, 0x46] },
]

export function sniffImageMime(buf) {
  for (const { mime, bytes } of IMAGE_MAGIC) {
    if (bytes.every((b, i) => buf[i] === b)) return mime
  }
  return 'image/png'
}

const TEXT_EXT = new Set([
  '.txt', '.md', '.json', '.yml', '.yaml', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.sh', '.bash', '.zsh', '.sql',
  '.css', '.html', '.htm', '.xml', '.csv', '.ini', '.conf', '.env', '.log', '.toml',
])

export function isTextFile(name) {
  const lower = String(name || '').toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot > 0 && TEXT_EXT.has(lower.slice(dot))
}

// 统一落盘路径：按会话 scope 建子目录隔离（logs/inbox/<chatId>/<消息id>-<安全文件名>）
export function inboxPath(inboxDir, messageId, name, fallbackExt = '', scope = '') {
  const safeScope = String(scope || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
  const dir = safeScope ? join(inboxDir, safeScope) : inboxDir
  mkdirSync(dir, { recursive: true })
  const safe = String(name || 'file')
    .replace(/[/\\?%*:|"<>]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120)
  const withExt = fallbackExt && !safe.includes('.') ? `${safe}${fallbackExt}` : safe
  return join(dir, `${String(messageId || Date.now()).slice(-16)}-${withExt}`)
}

// 图片块：agy 原生视觉，直接把字节塞进去
export function imageBlock(buf) {
  return {
    type: 'image',
    mimeType: sniffImageMime(buf),
    data: buf.toString('base64'),
  }
}
