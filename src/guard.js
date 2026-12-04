// 高危操作守卫：只保留纯判定逻辑（classifyDanger / isDangerousRemovalPath）。
// 只拦真正会破坏数据的命令（磁盘擦除、删库、破坏性 git、未点名或大范围 rm），其余放行。
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'

const HOME = homedir().replace(/\/+$/, '')

const SKILL_RE = /(?:^|\/)\.(?:claude|gemini)\/(?:config\/)?skills(?:\/|$)/
const GIT_DIR_RE = /(?:^|\/)\.git(?:\/|$)/

const PROJECTS = `${HOME}/Projects`

// 家目录下这些顶层条目视为受保护目录，直接删顶层需人工确认；删其内部具体子项不拦。
const PROTECTED_HOME = new Set([
  'Projects', 'logs', 'Documents', 'Desktop', 'Downloads',
])
const PROTECTED_HIDDEN = new Set([
  '.gemini', '.claude', '.ssh', '.gnupg', '.config', '.local', '.aws', '.kube', '.git',
])

// 一次性产物目录：删这些不拦（含 ~/.cache 之类的隐藏目录）。
const DISPOSABLE_RE = /(?:^|\/)(?:node_modules|__pycache__|\.pytest_cache|\.cache|\.npm|\.pnpm-store|dist|build|out|target|\.next|\.nuxt|coverage|\.turbo|\.venv|venv)(?:\/|$)/

const RM_TOKEN = /(?:^|[;&|\n`\s(])(?:sudo\s+)*(?:\/bin\/)?rm(?:\s|$)/
const FIND_DELETE = /\bfind\b[\s\S]{0,240}\s-(?:delete|exec)\b/
const XARGS_RM = /\bxargs\b[\s\S]{0,80}\brm\b/
const GIT_CLEAN_FORCE = /\bgit\s+clean\b[\s\S]{0,40}(?:-[a-zA-Z]*f|-f)/
const GIT_RESET_HARD = /\bgit\s+reset\s+(?:--hard|--merge|--keep)\b/
const GIT_CHECKOUT_BROAD = /\bgit\s+checkout\s+(?:--\s+)?(?:\.|:\S)/
const GIT_RESTORE_BROAD = /\bgit\s+restore\b[\s\S]{0,60}(?:\s\.|\s--worktree|\s--source|\s\*)/
const MKFS = /\bmkfs(?:\.\w+)?\b/
// of=/dev/null 这类是丢弃输出，不写盘，不算擦除
const DD_DISK = /\bdd\b[\s\S]{0,80}\bof=\/dev\/(?!null\b|zero\b|stdout\b|stderr\b|tty\b|urandom\b)/
const SHRED = /\bshred\b/
const WIPEFS = /\bwipefs\b/
const DROP_DB = /\b(?:drop\s+database|drop\s+schema|truncate\s+table)\b/i
const FORCE_PUSH = /\bgit\s+push\b[\s\S]{0,60}(?:--force|--force-with-lease|-f)\b/
const GIT_PUSH_DELETE = /\bgit\s+push\b[\s\S]{0,40}--delete\b/
function stripQuotes(token) {
  return String(token || '').replace(/^['"]|['"]$/g, '')
}

// rm 目标里带未展开的 shell 变量（`$VAR` / `${VAR}` / 反引号）时，值静态看不到。
// 把它当字面路径会在 cwd=家目录时解析成 `~/<变量名>`，误判成「家目录下一层」。
// 例外：`~` / `$HOME` / `${HOME}` 前缀能确定展开，仍走原判定。
const HOME_PREFIX_RE = /^(?:~|\$HOME|\$\{HOME\})(?:\/|$)/
const SHELL_VAR_RE = /\$\(|\$\{|\$[A-Za-z0-9_@*#?$!-]|`/

function isDynamicPath(token) {
  if (HOME_PREFIX_RE.test(token)) return false
  return SHELL_VAR_RE.test(token)
}

function expandHome(path) {
  if (path === '~' || path === '$HOME' || path === '${HOME}') return HOME
  if (path.startsWith('~/')) return HOME + path.slice(1)
  if (path.startsWith('$HOME/')) return HOME + path.slice(5)
  if (path.startsWith('${HOME}/')) return HOME + path.slice(7)
  return path
}

function normalize(path) {
  const expanded = expandHome(stripQuotes(path)).replace(/\/+$/, '') || '/'
  return expanded.replace(/\/{2,}/g, '/')
}

// 只保护「真正的资产根」：/ 本身、家目录、家目录下的资产条目、单个项目目录。
// 项目里的代码、临时目录、一次性产物都不算，删它们不发卡。
function isProtectedDir(abs) {
  if (abs === '/' || abs === HOME) return true
  if (dirname(abs) === '/') return true
  if (dirname(abs) === HOME) {
    const base = abs.slice(HOME.length + 1)
    if (PROTECTED_HOME.has(base)) return true
    if (base.startsWith('.')) return PROTECTED_HIDDEN.has(base)
    return false
  }
  if (dirname(abs) === PROJECTS) return true
  return false
}

export function isDangerousRemovalPath(rawPath, cwd = HOME) {
  const token = stripQuotes(rawPath)
  if (!token) return true
  // 裸通配 / 当前目录 / 上级目录：目标完全说不清，一律拦
  if (token === '.' || token === '..') return true
  if (/^\*+$/.test(token) || /^\.\.?\/+\**$/.test(token) || /^\.\.?\/+\*+$/.test(token)) return true
  if (isDynamicPath(token)) return false

  const expanded = expandHome(token)
  // 末尾的 /* 是「清空这个目录」，按目录本身判
  const bare = expanded.replace(/\/+$/, '').replace(/\/\*+$/, '')
  const target = bare || expanded
  const absolute = isAbsolute(target) ? normalize(target) : normalize(resolve(cwd, target))

  if (GIT_DIR_RE.test(`${absolute}/`)) return true
  if (DISPOSABLE_RE.test(absolute)) return false
  return isProtectedDir(absolute)
}

function tokensAfterRm(command) {
  const match = command.match(/(?:^|[;&|\n`\s(])(?:sudo\s+)*(?:\/bin\/)?rm(?=\s|$)/)
  if (!match || match.index == null) return []
  const rest = command.slice(match.index + match[0].length)
  const cut = rest.search(/[;&|\n]/)
  const args = (cut < 0 ? rest : rest.slice(0, cut)).trim()
  const out = []
  let seenEnd = false
  for (const token of args.split(/\s+/).filter(Boolean)) {
    if (!seenEnd && token === '--') {
      seenEnd = true
      continue
    }
    if (!seenEnd && token.startsWith('-') && token !== '-' && token !== '--') continue
    out.push(token)
  }
  return out
}

function findLooksBroad(command) {
  const at = command.search(/\bfind\b/)
  if (at < 0) return true
  const seg = command.slice(at).split(/[;|&\n]/)[0]
  // 带 -name / -type 之类限定的 find 是有界的，删的都是指定模式
  if (/\s-(?:name|path|iname|ipath|regex|type|size|newer)\b/.test(seg)) return false
  const start = seg.replace(/^\s*find\s+/, '').split(/\s+/).filter((t) => t && !t.startsWith('-'))[0] || '.'
  return isDangerousRemovalPath(start)
}

function xargsLooksBroad(command) {
  const m = command.match(/\bxargs\b[\s\S]{0,80}\brm\b/)
  if (!m) return true
  const head = command.slice(0, m.index + 5)
  if (/\bfind\b/.test(head)) return findLooksBroad(head)
  // `ls *.log | xargs rm` 这类有界通配放行，其余说不清来源的仍拦
  if (/\*\.[A-Za-z0-9]+/.test(head)) return false
  return true
}

function rmLooksBroad(command) {
  const paths = tokensAfterRm(command)
  if (paths.length === 0) return true
  if (paths.every((path) => SKILL_RE.test(normalize(path)))) return false
  return paths.some((path) => isDangerousRemovalPath(path))
}







// 抹掉 heredoc 正文和整行注释，引号内容保留 —— rm / find 要看真实路径。
function maskText(command) {
  let out = command.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?(?:\n\s*\2\s*(?:\n|$)|$)/g, ' ')
  out = out.replace(/(^|[;&|]\s*)#[^\n]*/g, '$1 ')
  return out
}

// 再抹掉引号内容，只剩 shell 骨架。给破坏性 git 判定用：
// 正文里提到 `git checkout -- .` 不算要执行它。
function codeOnly(command) {
  let out = command.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?(?:\n\s*\2\s*(?:\n|$)|$)/g, ' ')
  out = out.replace(/'(?:[^']*)'/g, "''")
  out = out.replace(/"(?:[^"\\]|\\.)*"/g, '""')
  out = out.replace(/(^|\s)#[^\n]*/g, '$1 ')
  return out
}

// 引号里可能藏着真要执行的 shell（`bash -c '...'`），单独捞出来再扫一遍。
function shellPayloads(command) {
  const out = []
  const re = /\b(?:bash|sh|zsh|dash)\s+-c\s+(['"])([\s\S]*?)\1/g
  let m
  while ((m = re.exec(command))) out.push(m[2])
  return out
}

export function classifyDanger(name, args) {
  if (name !== 'bash') return null
  const command = String(args?.command || '')
  if (!command.trim()) return null
  return classifyCommand(command)
}

function classifyCommand(command) {
  const masked = maskText(command)
  const strict = codeOnly(command)
  // masked 保留引号内容（`mysql -e "drop database x"` 要抓）；
  // strict 去掉引号内容（日志正文里提到 git checkout -- . 不该算）
  const kind = regexDanger(masked, strict)
  if (kind) return kind

  // shell 载荷递归走完整规则重判，防止通过 `bash -c 'rm -rf /'` 等引号嵌套绕过
  for (const payload of shellPayloads(command)) {
    const k = classifyCommand(payload)
    if (k) return k
  }

  if ((FIND_DELETE.test(masked) && findLooksBroad(masked)) || (XARGS_RM.test(masked) && xargsLooksBroad(masked))) {
    return '批量删除'
  }
  if (RM_TOKEN.test(masked) && !rmOwnedByXargs(masked) && rmLooksBroad(masked)) {
    return '未点名或大范围 rm'
  }
  return null
}

// rm 的输入来自 xargs 时（`ls *.log | xargs rm`），由 xargsLooksBroad 判断来源是否有界，
// 这里不再二次拦截，否则有界的情况会误报。
function rmOwnedByXargs(command) {
  const m = command.match(/(?:^|[;&|\n`\s(])(?:sudo\s+)*(?:\/bin\/)?rm(?=\s|$)/)
  if (!m) return false
  return /\bxargs\b[\s\S]{0,40}$/.test(command.slice(0, m.index))
}

function regexDanger(text, strict) {
  // 重启 / 杀本进程不发卡：授权靠对话确认，卡片容易被误点
  if (MKFS.test(text) || DD_DISK.test(text) || SHRED.test(text) || WIPEFS.test(text)) {
    return '磁盘擦除'
  }
  if (DROP_DB.test(text)) return '删库'
  if (FORCE_PUSH.test(strict) || GIT_PUSH_DELETE.test(strict)) return '破坏性 git push'
  if (GIT_CLEAN_FORCE.test(strict) || GIT_RESET_HARD.test(strict) || GIT_CHECKOUT_BROAD.test(strict) || GIT_RESTORE_BROAD.test(strict)) {
    return '破坏性 git 回退'
  }
  return null
}
