// 模型与思考强度的对应关系。
// agy 的 session/new 会把可用组合平铺进 models.availableModels，
// 形如 gemini-4-neon-xhigh / claude-opus-5-5-high，Orchestrator 系列不带后缀。
// 所以"最高档"必须按模型单独算：统一设 xhigh 会在 Carbon / Claude 上失败。

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

export const EFFORT_LABEL = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

export const EFFORT_SHORT = {
  low: 'low',
  medium: 'med',
  high: 'hig',
  xhigh: 'xhg',
  max: 'max',
}

// 进度卡前缀与绿头 Done 卡使用的紧凑短别名
export const MODEL_ALIASES = {
  'gemini-4-neon': 'g4n',
  'gemini-4-carbon': 'g4c',
  'gemini-4-hydrogen': 'g4h',
  'gemini-pro-orchestrator-neon': 'orch-n',
  'gemini-pro-orchestrator-carbon': 'orch-c',
  'gemini-pro-orchestrator': 'orch-c',
  'gemini-pro-orchestrator-argon': 'orch-a',
  'claude-opus-5-5': 'opus',
  'claude-sonnet-5-5': 'sonnet',
}

export const MODEL_NAMES = {
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
  'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
  'gemini-pro-orchestrator-carbon': 'Orchestrator (Carbon)',
  'gemini-pro-orchestrator-argon': 'Orchestrator (Argon)',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
}

export const MODEL_GROUPS = [
  { key: 'gemini', title: 'Gemini', color: 'blue', hint: '' },
  { key: 'orchestrator', title: 'Orchestrator', color: 'purple', hint: '多智能体编排 · 不分档' },
  { key: 'claude', title: 'Claude', color: 'orange', hint: '' },
  { key: 'gpt', title: 'GPT / OpenAI', color: 'green', hint: '' },
  { key: 'other', title: '其他', color: 'grey', hint: '' },
]

// 兼容扁平 options 与 ACP 未来可能返回的原生分组 options
export function flattenModelOptions(options) {
  const out = []
  for (const item of options || []) {
    if (!item) continue
    if (Array.isArray(item.options)) {
      for (const sub of item.options) {
        if (sub?.value) out.push({ ...sub, group: sub.group || item.name || item.group || '' })
      }
    } else if (item.value) {
      out.push(item)
    }
  }
  return out
}

export function classifyModelGroup(opt) {
  const id = String(opt?.value || opt || '').toLowerCase()
  const name = String(opt?.name || '').toLowerCase()
  if (/orchestrator/.test(id) || /orchestrator/.test(name)) return 'orchestrator'
  if (/^gemini\b|^gemini-/.test(id) || /\bgemini\b/.test(name)) return 'gemini'
  if (/^claude\b|^claude-/.test(id) || /\bclaude\b/.test(name)) return 'claude'
  if (/^(?:gpt|o[1-9](?:-|$)|codex)/.test(id) || /\b(?:gpt|openai|codex)\b/.test(name)) return 'gpt'
  return 'other'
}

// 将模型选项按系列分组，空组略过，组内保持 agy 返回顺序
export function groupModels(options, currentId = null) {
  const flat = flattenModelOptions(options)
  const buckets = new Map(MODEL_GROUPS.map((g) => [g.key, []]))
  for (const item of flat) {
    const key = classifyModelGroup(item)
    buckets.get(key).push(item)
  }
  const groups = []
  for (const meta of MODEL_GROUPS) {
    const items = buckets.get(meta.key)
    if (!items.length) continue
    groups.push({
      ...meta,
      items,
      hasCurrent: Boolean(currentId && items.some((x) => x.value === currentId)),
    })
  }
  return groups
}

const ALIAS_TO_MODEL = Object.fromEntries(
  Object.entries(MODEL_ALIASES).map(([id, alias]) => [alias.toLowerCase(), id]),
)

export function modelNameById(modelId) {
  if (!modelId) return '-'
  return MODEL_NAMES[modelId] || String(modelId)
}

export function modelAliasById(modelId) {
  if (!modelId) return 'agy'
  if (MODEL_ALIASES[modelId]) return MODEL_ALIASES[modelId]
  return String(modelId)
    .replace(/^gemini-pro-orchestrator-/, 'orch-')
    .replace(/^gemini-/, 'g')
    .replace(/^claude-/, '')
    .slice(0, 12)
}

// 解析单轮临时模型指令：如 "/opus 帮我审核方案" → { alias: 'opus', modelId: 'claude-opus-5-5', body: '帮我审核方案' }
export function parseModelOverride(raw) {
  const text = String(raw || '').trim()
  if (!text.startsWith('/')) return null
  const m = text.match(/^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i)
  if (!m) return null
  const alias = m[1].toLowerCase()
  const modelId = ALIAS_TO_MODEL[alias]
  if (!modelId) return null
  return { alias, modelId, body: (m[2] || '').trim() }
}

function opt(session, id) {
  return session?.configOptions?.find((c) => c.id === id)
}

function modelIds(session) {
  return (session?.models?.availableModels || []).map((m) => m.modelId)
}

// 当前模型的人类可读名，直接用 agy 给的，避免维护一张会漂移的映射表
export function modelName(session) {
  const o = opt(session, 'model')
  const cur = o?.currentValue
  return flattenModelOptions(o?.options).find((x) => x.value === cur)?.name || cur || '-'
}

// 紧凑短别名：优先查表，未知模型取合理短串，避免手机端标题截断
export function modelAlias(session) {
  return modelAliasById(currentModelId(session))
}

// 指定模型实际支持的强度，按 low → xhigh 排序
export function effortsFor(session, baseModel) {
  if (!baseModel) return []
  const ids = modelIds(session)
  return EFFORTS.filter((e) => ids.includes(`${baseModel}-${e}`))
}

// 该模型能选的最高强度；不分档的模型（Orchestrator）返回 null
export function topEffortFor(session, baseModel) {
  const list = effortsFor(session, baseModel)
  return list.length ? list[list.length - 1] : null
}

export function currentModelId(session) {
  return opt(session, 'model')?.currentValue || null
}

// 当前模型生效的思考强度；不分档的模型（Orchestrator）固定返回 null
export function currentEffort(session) {
  const mid = currentModelId(session)
  if (!mid || !effortsFor(session, mid).length) return null
  return opt(session, 'thought_level')?.currentValue || null
}

// 进度块前缀用的 3 字母强度缩写；不分档模型返回空串
export function effortAlias(session) {
  const eff = currentEffort(session)
  if (!eff) return ''
  return EFFORT_SHORT[eff] || eff.slice(0, 3)
}

// 解析新会话应使用的模型：优先沿用 preferredModel（需在可用选项内），否则保持当前默认
export function resolveTargetModel(session, preferredModel) {
  const cur = currentModelId(session)
  if (!preferredModel) return { targetModel: cur, needSet: false, matched: true }
  const options = flattenModelOptions(opt(session, 'model')?.options)
  const valid = options.some((o) => o.value === preferredModel)
  if (!valid) return { targetModel: cur, needSet: false, matched: false }
  return { targetModel: preferredModel, needSet: preferredModel !== cur, matched: true }
}

// 解析目标模型应使用的思考强度：
// - 不分档（Orchestrator）返回 null
// - 有偏好且允许沿用时：命中则直接沿用，不支持则切到 EFFORTS 序中最相近的档位（同距取较低档，不主动升档）
// - 无偏好时：返回该模型最高档
export function resolveTargetEffort(session, targetModel, preferredEffort, { usePreferred = true } = {}) {
  const supported = effortsFor(session, targetModel)
  if (!supported.length) return null
  if (usePreferred && preferredEffort) {
    if (supported.includes(preferredEffort)) return preferredEffort
    const targetIdx = EFFORTS.indexOf(preferredEffort)
    if (targetIdx !== -1) {
      let best = supported[0]
      let bestDist = Math.abs(EFFORTS.indexOf(best) - targetIdx)
      for (let i = 1; i < supported.length; i++) {
        const dist = Math.abs(EFFORTS.indexOf(supported[i]) - targetIdx)
        if (dist < bestDist) {
          best = supported[i]
          bestDist = dist
        }
      }
      return best
    }
  }
  return supported[supported.length - 1]
}
