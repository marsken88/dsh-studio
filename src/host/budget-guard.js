/* 成本预算的纯逻辑：单卡 / 所属需求累计用量的上限判定。
 *
 * 现有 config.costs 里的 budgetRuns / budgetHours 只在效能页显示进度，不会拦派单。
 * 这里补上真正的自动止损：从 studio-* 会话日志汇总每张卡的 Token 与金额，
 * 达到单卡或所属需求的预算上限后，由派单器把卡标成阻塞，不再继续花钱。
 *
 * 金额依赖 config.costs.prices；未配价目表的调用不计入金额（Token 预算仍生效），
 * 所以金额判断是「已知金额的下界」，不会因为未知价目误以为已停止。
 */
import { costOf, sanitizeBudgetCaps, summarizeUsage } from './usage.js'
export { sanitizeBudgetCaps }

/** 配置 → 运行时口径（字段名与 config.costs 一致，少一层映射）。 */
export function budgetCaps(costs) {
  return sanitizeBudgetCaps(costs)
}

export function hasBudgetCaps(caps) {
  return Boolean(caps && (caps.taskBudgetTokens > 0 || caps.taskBudgetYuan > 0 || caps.requirementBudgetTokens > 0 || caps.requirementBudgetYuan > 0))
}

/**
 * 会话 → 按 taskId 汇总。会话日志是一条会话一条记录（可能属于同一张卡的多个专家/多代），
 * 无卡会话（adHoc）不计入任何一张卡。
 * cost 是已知价目部分的合计；unknownCalls 让调用方知道金额是否完整。
 */
export function collectBudgetUsage(sessions, prices) {
  const out = {}
  const list = Array.isArray(prices) ? prices : []
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (session === null || typeof session !== 'object' || session.adHoc === true) continue
    const taskId = String(session.taskId ?? '').trim()
    if (taskId === '') continue
    const summary = summarizeUsage(session.usage)
    const money = costOf(list, session.usage)
    const row = out[taskId] ?? { tokens: 0, cost: 0, calls: 0, unknownCalls: 0 }
    row.tokens += summary.total
    row.calls += summary.calls
    if (typeof money.cost === 'number' && Number.isFinite(money.cost)) row.cost += money.cost
    row.unknownCalls += money.unknownCalls
    out[taskId] = row
  }
  for (const row of Object.values(out)) row.cost = Math.round(row.cost * 10000) / 10000
  return out
}

/**
 * 这张卡是否已到达预算上限。
 * 先看单卡预算，再看所属需求下所有卡的累计预算；达到（>=）即停，不等下一轮再花一笔。
 */
export function budgetStopFor({ caps, task, usageByTask = {}, tasks = [] }) {
  if (caps === null || typeof caps !== 'object' || task === null || typeof task !== 'object') return null
  if (task.status === 'done') return null
  const own = usageByTask[task.id] ?? { tokens: 0, cost: 0 }
  const stop = (scope, metric, used, limit) => {
    if (!(Number(limit) > 0) || !(Number(used) >= Number(limit))) return null
    return {
      scope,
      metric,
      used: Number(used),
      limit: Number(limit),
      taskId: String(task.id ?? ''),
      ...(scope === 'requirement' ? { requirementId: String(task.requirementId ?? '') } : {}),
    }
  }
  const taskStop = stop('task', 'tokens', own.tokens, caps.taskBudgetTokens)
    ?? stop('task', 'yuan', own.cost, caps.taskBudgetYuan)
  if (taskStop !== null) return taskStop

  const requirementId = String(task.requirementId ?? '').trim()
  if (requirementId === '') return null
  const ids = new Set((Array.isArray(tasks) ? tasks : [])
    .filter(item => String(item?.requirementId ?? '') === requirementId)
    .map(item => String(item?.id ?? ''))
    .filter(id => id !== ''))
  ids.add(String(task.id ?? ''))
  let tokens = 0
  let cost = 0
  for (const id of ids) {
    const row = usageByTask[id] ?? null
    if (row === null) continue
    tokens += Number(row.tokens) || 0
    cost += Number(row.cost) || 0
  }
  return stop('requirement', 'tokens', tokens, caps.requirementBudgetTokens)
    ?? stop('requirement', 'yuan', cost, caps.requirementBudgetYuan)
}

export function formatBudgetTokens(value) {
  const number = Math.max(0, Math.round(Number(value) || 0))
  return String(number).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function formatBudgetYuan(value) {
  const number = Math.max(0, Number(value) || 0)
  return `¥${number.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`
}

/** 写进 task.blocked.reason / history 的原因：说清是哪个上限、用了多少、怎么恢复。 */
export function budgetBlockMessage(stop) {
  if (stop === null || typeof stop !== 'object') return ''
  const scope = stop.scope === 'requirement' ? '所属需求累计' : '本卡累计'
  const label = stop.scope === 'requirement' ? '需求' : '单卡'
  const metric = stop.metric === 'tokens' ? 'Token' : '金额'
  const used = stop.metric === 'tokens' ? `${formatBudgetTokens(stop.used)} tokens` : formatBudgetYuan(stop.used)
  const limit = stop.metric === 'tokens' ? `${formatBudgetTokens(stop.limit)} tokens` : formatBudgetYuan(stop.limit)
  return `成本预算到上限，自动派单已停止：${scope} ${used}，已达到${label}${metric}预算 ${limit}。` +
    '请到「设置 → 成本与预算」调高上限，再手动解除阻塞后继续。'
}
