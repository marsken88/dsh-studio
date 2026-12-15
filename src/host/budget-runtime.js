/* 成本闸门的执行侧：读会话用量、在派单前把达到预算的卡阻塞。
 *
 * 会话日志读取按 mtime 缓存；这里再做一层短 TTL，避免每 5 秒 tick 扫一遍目录。
 * 没配任何新预算时直接返回，不读日志。
 * 读不到日志时 fail-closed：不把「读不出来」当成「用量为 0」，而是停止派单并写清原因。
 */
import { collectSessionUsageReport } from './session-usage.js'
import { budgetBlockMessage, budgetCaps, budgetStopFor, collectBudgetUsage, hasBudgetCaps } from './budget-guard.js'

const USAGE_TTL_MS = 15_000
let cache = null

/** 测试/集成脚本切换 DSH_HOME 或价格表后清掉短缓存。 */
export function resetBudgetUsageCache() {
  cache = null
}

async function loadUsage(state, options) {
  const prices = Array.isArray(state.config?.costs?.prices) ? state.config.costs.prices : []
  const key = JSON.stringify({ prices, home: String(process.env.DSH_HOME ?? '') })
  const now = Date.now()
  const ttl = Number(options.maxAgeMs) > 0 ? Number(options.maxAgeMs) : USAGE_TTL_MS
  if (cache !== null && cache.key === key) {
    if (cache.pending instanceof Promise) return cache.pending
    if (now - cache.at < ttl) return cache.value
  }
  const collect = typeof options.collectSessionUsage === 'function' ? options.collectSessionUsage : collectSessionUsageReport
  const pending = Promise.resolve()
    .then(async () => {
      const raw = await collect()
      const sessions = Array.isArray(raw) ? raw : (Array.isArray(raw?.sessions) ? raw.sessions : [])
      const errors = Array.isArray(raw) ? [] : (Array.isArray(raw?.errors) ? raw.errors : [])
      return { usageByTask: collectBudgetUsage(sessions, prices), errors }
    })
    .then(value => {
      cache = { key, at: Date.now(), value }
      return value
    })
    .catch(error => {
      cache = null
      throw error
    })
  cache = { key, at: 0, pending }
  return pending
}

/**
 * 读日志失败只影响「可能相关」的卡：
 *   - 本卡日志读不出来 → 单卡预算无法核对；
 *   - 所属需求下有日志读不出来 → 需求累计预算无法核对；
 *   - 无法归属到卡的全局目录错误 → 保守地影响所有卡；
 *   - 其它卡 / 无卡聊天的旧坏日志不拦这张卡（避免一颗老鼠屎停掉全公司）。
 */
export function relevantBudgetErrors(errors, task, tasks = [], caps = {}) {
  const ids = new Set([String(task?.id ?? '')])
  const requirementId = String(task?.requirementId ?? '').trim()
  if (requirementId !== '' && ((Number(caps.requirementBudgetTokens) || 0) > 0 || (Number(caps.requirementBudgetYuan) || 0) > 0)) {
    for (const item of Array.isArray(tasks) ? tasks : []) {
      if (String(item?.requirementId ?? '') === requirementId) ids.add(String(item?.id ?? ''))
    }
  }
  return (Array.isArray(errors) ? errors : []).filter(error => {
    if (error?.adHoc === true) return false
    const taskId = String(error?.taskId ?? '')
    return taskId === '' || ids.has(taskId)
  })
}

async function blockTask(store, task, reason) {
  let changed = false
  await store.mutate(draft => {
    const target = (draft.tasks ?? []).find(entry => entry.id === task.id)
    if (target === undefined || (target.blocked !== null && target.blocked !== undefined)) return
    const at = Date.now()
    target.blocked = { by: '系统', at, reason }
    target.blockedReason = reason
    target.history = [...(target.history ?? []), { at, by: '系统', status: target.status, note: reason }]
    changed = true
  }).catch(() => {})
  return changed
}

/**
 * 派单前的成本检查（自动 tick 与所有手动入口共用）。
 * 到线或无法核对用量时把卡标成阻塞（by=系统）并写清原因；同一张卡已阻塞时不会重复写历史。
 * 返回值带 `reason`，调用方（例如 launch）可以原样报给人看。
 */
export async function enforceTaskBudget(store, task, options = {}) {
  if (task === null || task === undefined || task.status === 'done') return null
  const state = store.snapshot()
  const caps = budgetCaps(state.config?.costs)
  if (!hasBudgetCaps(caps)) return null
  let report
  if (options.usageByTask !== undefined && options.usageByTask !== null) {
    report = { usageByTask: options.usageByTask, errors: [] }
  } else {
    try {
      report = await loadUsage(state, options)
    } catch (error) {
      report = { usageByTask: {}, errors: [{ taskId: '', adHoc: false, message: String(error?.message ?? error ?? '读取失败').slice(0, 200) }] }
    }
  }
  const relevant = relevantBudgetErrors(report?.errors, task, state.tasks ?? [], caps)
  if (relevant.length > 0) {
    const reason = `成本预算无法核对：${relevant.length} 个会话日志读不出来（${String(relevant[0]?.message ?? '未知错误').slice(0, 140)}）。为避免超支已停止自动派单；请修复日志读取/压缩后端，或把预算设为 0 后手动解除阻塞。`
    const changed = await blockTask(store, task, reason)
    return { code: 'budget_unavailable', reason, changed }
  }
  const stop = budgetStopFor({ caps, task, usageByTask: report?.usageByTask ?? {}, tasks: state.tasks ?? [] })
  if (stop === null) return null
  const reason = budgetBlockMessage(stop)
  const changed = await blockTask(store, task, reason)
  return { ...stop, code: 'budget_exceeded', reason, changed }
}
