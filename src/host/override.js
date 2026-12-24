import { isAiSignoff } from './intervention.js'

/* 与 domain.js 的 STATUSES 顺序一致；domain 反过来 import 本模块的 sanitizeOverride，
   所以这里不 import domain，避免初始化环。列序变化时两边要一起改。 */
const STATUS_ORDER = ['clarify', 'design', 'dev_ready', 'dev', 'review', 'test', 'accept', 'done']
const order = new Map(STATUS_ORDER.map((id, index) => [id, index]))
const OVERRIDE_NOTE = /^override[：:]/
const CODE_LIKE_TYPES = new Set(['dev', 'bug', 'test'])
const categoryOf = (raw) => (raw === 'rework' || raw === 'verification' ? raw : 'bypass')

/** 历史 `override：…` 的事件在卡上的分类。
 *  - rework：目标列比上一列靠前的返工回退（review/test → dev 等）；
 *  - verification：没有任何代码改动、却在 reviewGate 列上用了 override 的验证/文档卡；
 *  - bypass：真正绕过了设计/评审/准出闸门的强制放行。
 *  老数据没有事件上下文时按 bypass 计（宁紧勿松）。 */
function classifyCardOverride(task, to, from, historyBefore) {
  const a = order.get(String(from ?? ''))
  const b = order.get(String(to ?? ''))
  if (a !== undefined && b !== undefined && b < a) return 'rework'
  if (String(to ?? '') === 'test') {
    const codeLike = CODE_LIKE_TYPES.has(String(task?.type ?? ''))
    const hasCoding = task?.coding !== null && task?.coding !== undefined
    const hasWorktree = task?.worktree !== null && task?.worktree !== undefined
    const touchedDev = [from, ...(historyBefore ?? []).map(entry => entry?.status)]
      .some(status => status === 'dev' || status === 'review')
    if (!codeLike && !hasCoding && !hasWorktree && !touchedDev) return 'verification'
  }
  return 'bypass'
}

/** 一张卡上的全部 override 事件。优先读 history（每次调用都留了一条 `override：原因`），
 *  老数据没有 history 记录时才退回读 task.override（只保留最后一次，无法还原次数）。 */
function cardOverrideEvents(task) {
  const history = Array.isArray(task?.history) ? task.history : []
  const events = []
  let fromStatus = ''
  for (let index = 0; index < history.length; index += 1) {
    const entry = history[index] ?? {}
    const to = String(entry.status ?? '')
    const note = String(entry.note ?? '')
    if (OVERRIDE_NOTE.test(note)) {
      events.push({
        kind: 'card',
        id: String(task.id ?? ''),
        code: String(task.code ?? ''),
        title: String(task.title ?? ''),
        status: to || String(task.status ?? ''),
        from: fromStatus,
        by: String(entry.by ?? ''),
        at: Number(entry.at) || 0,
        reason: note.replace(OVERRIDE_NOTE, '').trim(),
        category: classifyCardOverride(task, to, fromStatus, history.slice(0, index)),
      })
    }
    if (to !== '') fromStatus = to
  }
  if (events.length > 0) return events

  // 兼容 0.1.42 之后、history 补记 override 之前的老数据（以及只构造了 task.override 的旧调用方）。
  const legacy = task?.override
  if (legacy === null || legacy === undefined || typeof legacy !== 'object') return events
  const at = Number(legacy.at) || 0
  const before = history.filter(entry => (Number(entry?.at) || 0) <= at)
  const from = String(before.length > 0 ? (before[before.length - 1]?.status ?? '') : '')
  const to = String(task?.status ?? '')
  return [{
    kind: 'card',
    id: String(task.id ?? ''),
    code: String(task.code ?? ''),
    title: String(task.title ?? ''),
    status: to,
    from: from === to ? '' : from,
    by: String(legacy.by ?? ''),
    at,
    reason: String(legacy.reason ?? ''),
    category: classifyCardOverride(task, to, from === to ? '' : from, before),
  }]
}

// 绕过准出的记录：以前只写进 history 的一句话，需求准出看不到。
/** 绕过准出的清单：逐条读卡 history 里的 override 事件 + 需求级 requirement.override。
 *
 *  为什么单独拎出来：override 是「门禁说不行，人/agent 硬推」的逃生舱，它本身合法，
 *  但如果没人统计，就等于「绕过多少次、谁绕的、为什么」，平台自己都不知道。
 *  这里只读已有事实，不加埋点。
 *
 *  口径：
 *   - total 是事件数（同一张卡 override 两次算两次），不是有 override 的卡数；
 *     history 缺失时退回 task.override，每张卡最多一条；
 *   - rework / verification 是回归「门禁误报」的绕行，bypass 才是真正绕过质量闸门；
 *   - overLimit 与工作台风险按 bypass 判断（上限 max 是给真实绕过用的）。 */
export function overrideSummary(state, options = {}) {
  const since = Number(options?.since) || 0
  /* project 给了就只算这个项目：卡看 task.project、需求看 requirement.project；
     两边都取不到时归「未归属」——全公司口径（project='') 里算进去，单选某个项目时不出现。 */
  const project = String(options?.project ?? '')
  const inProject = value => project === '' || String(value ?? '') === project
  const cards = []
  for (const task of state?.tasks ?? []) {
    if (!inProject(task?.project)) continue
    for (const event of cardOverrideEvents(task)) {
      if (event.at >= since) cards.push(event)
    }
  }
  const requirements = []
  for (const requirement of state?.requirements ?? []) {
    /* requireProjectGuard: 需求侧同样按项目收 */
    if (!inProject(requirement?.project)) continue
    const entry = requirement?.override
    if (entry === null || entry === undefined || typeof entry !== 'object') continue
    const at = Number(entry.at) || 0
    if (at < since) continue
    requirements.push({
      kind: 'requirement',
      id: String(requirement.id ?? ''),
      code: String(requirement.code ?? ''),
      title: String(requirement.title ?? ''),
      status: String(requirement.status ?? ''),
      from: '',
      by: String(entry.by ?? ''),
      at,
      reason: String(entry.reason ?? ''),
      category: categoryOf(requirement.category ?? 'bypass'),
    })
  }
  const config = options?.config ?? options?.state?.config ?? options?.state ?? {}
  const list = [...cards, ...requirements].sort((a, b) => b.at - a.at)
  const counts = new Map()
  const byCategory = { rework: 0, verification: 0, bypass: 0 }
  let byAgent = 0
  let byHuman = 0
  let byUnknown = 0
  for (const item of list) {
    item.category = categoryOf(item.category)
    byCategory[item.category] += 1
    const key = item.by.trim() === '' ? '（没记签名人）' : item.by
    counts.set(key, (counts.get(key) ?? 0) + 1)
    // 和签字同一套口径：专家名册里的名字算 AI，会话痕迹算 AI，其余算人。
    if (item.by.trim() === '') byUnknown += 1
    else if (isAiSignoff({ by: item.by }, config)) { item.ai = true; byAgent += 1 }
    else byHuman += 1
  }
  const max = Number(options?.max) > 0 ? Number(options.max) : 0
  return {
    total: list.length,
    cards: cards.length,
    requirements: requirements.length,
    noReason: list.filter(item => item.reason.trim() === '').length,
    byAgent,
    byHuman,
    byUnknown,
    byCategory,
    max,
    overLimit: max > 0 && byCategory.bypass > max,
    byPerson: [...counts.entries()].map(([by, count]) => ({ by, count })).sort((a, b) => b.count - a.count),
    list: list.slice(0, 50),
  }
}

/** 结构化 override：谁、什么时候、为什么跳过了门禁。null 表示清掉记录。 */
export function sanitizeOverride(raw) {
  if (raw === null) return null
  if (raw === undefined || typeof raw !== 'object') return undefined
  return {
    by: String(raw.by ?? '').trim().slice(0, 60),
    at: Number(raw.at) || Date.now(),
    reason: String(raw.reason ?? '').trim().slice(0, 300),
  }
}
