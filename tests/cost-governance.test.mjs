// 成本治理：工具读取默认精简、预算纯逻辑、派单前硬闸门。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'

import { budgetBlockMessage, budgetCaps, budgetStopFor, collectBudgetUsage, hasBudgetCaps } from '../src/host/budget-guard.js'
import { enforceTaskBudget, resetBudgetUsageCache } from '../src/host/budget-runtime.js'
import { Dispatcher } from '../src/host/dispatcher.js'
import { planDispatch } from '../src/host/dispatch-order.js'
import { defaultConfig, sanitizeCosts, sanitizeRequirement } from '../src/host/domain.js'
import { SecretStore, StudioStore } from '../src/host/store.js'
import { requirementToolView, taskToolView } from '../src/host/tool-views.js'
import { configureToolHost, registerTools } from '../src/host/tools.js'
import { sanitizeBudgetCaps } from '../src/host/usage.js'

const bigText = (char, count) => char.repeat(count)

const sampleTask = () => ({
  id: 't-1', code: 'DEV-001', title: '（自检）大卡', type: 'dev', status: 'dev', role: 'dev', priority: 'normal',
  requirement: '需求正文',
  requirementId: 'req-1', pointId: 'p1', parent: '',
  checklist: [{ id: 'c1', text: '实现', done: false, note: 'n'.repeat(800) }],
  artifacts: [
    { id: 'a1', kind: 'design', title: '设计全文', status: 'delivered', content: bigText('D', 50_000), ref: 'design.md' },
    { id: 'a2', kind: 'report', title: '测试报告', status: 'delivered', content: bigText('R', 30_000), ref: 'report.md' },
  ],
  comments: Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, author: i % 2 === 0 ? 'dev' : 'qa', at: i, body: `评论 ${i} ` + bigText('x', 3000) })),
  history: Array.from({ length: 30 }, (_, i) => ({ at: i, by: 'dev', status: 'dev', note: `历史 ${i} ` + bigText('h', 600) })),
  cases: [{
    id: 'case-1', title: '接口可用', expected: '200', result: 'pass', tier: 'integration', pointId: 'p1',
    preconditions: bigText('p', 900), steps: ['步骤1', '步骤2'], http: { method: 'GET', path: '/x', expectStatus: 200 },
    note: '备注', lastRun: { ok: true, status: 200, ms: 12, error: '', preview: bigText('v', 1000), response: bigText('w', 2000) },
  }],
  feed: Array.from({ length: 20 }, (_, i) => ({ at: i, kind: 'tool', body: `播报 ${i} ` + bigText('f', 1000) })),
  testRuns: [{ at: 1, passed: 1, total: 1, results: [{ preview: bigText('r', 1000) }] }],
  insight: { source: 'tokenMeasurement', at: 123, sessionId: 'studio-t-1-dev', data: { anchor: { usage: { totalTokens: 9000, inputTokens: 1000, outputTokens: 2000, cacheReadTokens: 6000 } }, huge: bigText('z', 50_000) } },
  gitlabMR: { iid: 0 }, worktree: null,
})

test('tool-views: task_get 默认精简，但关键决策字段、所有 id 和计数都在', () => {
  const task = sampleTask()
  const rawSize = JSON.stringify(task).length
  const compact = taskToolView(task)
  assert.equal(compact._view, 'compact')
  assert.equal(compact.id, 't-1')
  assert.equal(compact.title, task.title)
  assert.equal(compact.requirement, task.requirement)
  assert.deepEqual(compact.checklist.map(item => item.id), ['c1'])
  assert.equal(compact.artifacts.length, 2)
  assert.equal(compact.artifacts[0].content, undefined, '默认不带交付物正文')
  assert.equal(compact.artifacts[0].contentLength, 50_000, '元数据里保留正文长度，方便按需取')
  assert.equal(compact.comments.length, 8)
  assert.equal(compact.comments[0].id, 'c22', '只保留最近 8 条')
  assert.ok(compact.comments[0].body.length <= 1501, '长评论截断，防止一条评论吃满上下文')
  assert.equal(compact.commentsTotal, 30)
  assert.equal(compact.commentsOmitted, 22)
  assert.equal(compact.history.length, 5)
  assert.equal(compact.historyTotal, 30)
  assert.equal(compact.feed, undefined, '默认不带机器播报')
  assert.equal(compact.feedTotal, 20)
  assert.equal(compact.testRuns, undefined, '默认不带整批测试明细')
  assert.equal(compact.testRunsTotal, 1)
  assert.equal(compact.insight, undefined, '默认不带巨大 tokenMeasurement 原始对象')
  assert.equal(compact.tokenUsage.total, 9000)
  assert.equal(compact.cases[0].http, undefined)
  assert.equal(compact.cases[0].executable, true)
  assert.equal(compact.cases[0].lastRun.preview, undefined)
  assert.equal(compact.cases[0].stepsCount, 2)
  assert.ok(JSON.stringify(compact).length < rawSize / 2, '大卡应明显瘦身')
})

test('tool-views: task_get 可按交付物/条数按需取，full:true 返回原样完整任务', () => {
  const task = sampleTask()
  const one = taskToolView(task, { artifactId: 'a2', commentLimit: 2, historyLimit: 1, feedLimit: 3 })
  assert.equal(one.artifacts[0].content, undefined)
  assert.equal(one.artifacts[1].content, bigText('R', 30_000))
  assert.equal(one.comments.length, 2)
  assert.equal(one.comments[0].id, 'c28')
  assert.equal(one.history.length, 1)
  assert.equal(one.feed.length, 3)
  assert.equal(one.feed[0].at, 17)
  assert.ok(one.feed[0].body.length <= 501)
  assert.equal(taskToolView(task, { includeArtifactContent: true }).artifacts[1].content.length, 30_000)
  assert.equal(taskToolView(task, { full: true }), task, 'full:true 必须原样返回，不能丢执行明细/原数据')
})

test('tool-views: requirement_get 默认不把需求文档、交付物正文和完整任务再灌一遍', () => {
  const payload = {
    requirement: {
      id: 'req-1', code: 'REQ-2026-001', title: '需求', description: '描述', status: 'active', priority: 'normal',
      points: [{ id: 'p1', title: '功能', acceptance: [{ id: 'a1', text: '通过' }] }],
      docs: [{ id: 'd1', kind: 'prd', title: 'PRD', version: 'v1.0', status: 'draft', content: bigText('P', 80_000) }],
      comments: Array.from({ length: 12 }, (_, i) => ({ id: `rc${i}`, author: 'product', body: `需求评论 ${i} ` + bigText('q', 2000) })),
      history: Array.from({ length: 12 }, (_, i) => ({ at: i, by: 'product', note: `需求历史 ${i} ` + bigText('h', 500) })),
    },
    tasks: [sampleTask()],
    artifacts: [
      { id: 'ra1', kind: 'report', title: '报告', content: bigText('A', 90_000), taskCode: 'DEV-001' },
      { id: 'ra2', kind: 'design', title: '设计', content: bigText('B', 20_000), taskCode: 'DEV-002' },
    ],
    mrs: [{ iid: 3, taskCode: 'DEV-001' }],
    byStatus: { dev: 1 }, byType: { dev: 1 },
    metrics: { total: 1, done: 0, artifacts: 2 },
    matrix: { summary: { coverageRate: 100 }, points: [{ id: 'p1', covered: true }] },
    progress: { gate: { blockers: [] } },
  }
  const compact = requirementToolView(payload)
  assert.equal(compact._view, 'compact')
  assert.equal(compact.requirement.docs[0].content, undefined)
  assert.equal(compact.requirement.docs[0].contentLength, 80_000)
  assert.equal(requirementToolView(payload, { docId: 'd1' }).requirement.docs[0].content.length, 80_000, '单篇需求文档可按 docId 取')
  assert.equal(compact.requirement.comments.length, 6)
  assert.equal(compact.requirement.commentsTotal, 12)
  assert.equal(compact.requirement.history.length, 5)
  assert.equal(compact.tasks[0].id, 't-1')
  assert.equal(compact.tasks[0].comments, undefined, '任务只留索引，不把整张卡再灌一遍')
  assert.equal(compact.tasks[0].artifacts, undefined)
  assert.equal(compact.artifacts[0].content, undefined)
  assert.equal(compact.artifacts[0].contentLength, 90_000)
  assert.deepEqual(compact.matrix, payload.matrix, '矩阵与门禁进度不丢')
  assert.deepEqual(compact.progress, payload.progress)
  assert.equal(requirementToolView(payload, { full: true }), payload)
})

test('budget: 配置字段清洗、0 表示关闭、容错非法值与小数金额', () => {
  assert.deepEqual(sanitizeBudgetCaps({ taskBudgetTokens: 1000.6, taskBudgetYuan: 1.239, requirementBudgetTokens: -1, requirementBudgetYuan: 'bad' }), {
    taskBudgetTokens: 1001, taskBudgetYuan: 1.24, requirementBudgetTokens: 0, requirementBudgetYuan: 0,
  })
  const defaults = defaultConfig().costs
  assert.equal(defaults.taskBudgetTokens, 0)
  assert.equal(defaults.taskBudgetYuan, 0)
  assert.equal(defaults.requirementBudgetTokens, 0)
  assert.equal(defaults.requirementBudgetYuan, 0)
  const merged = sanitizeCosts({ budgetRuns: 20, taskBudgetTokens: '5000', prices: [] })
  assert.equal(merged.budgetRuns, 20)
  assert.equal(merged.taskBudgetTokens, 5000)
  assert.equal(merged.taskBudgetYuan, 0)
  assert.equal(hasBudgetCaps(budgetCaps(merged)), true)
  assert.equal(hasBudgetCaps(budgetCaps({})), false)
})

test('budget: 用量按卡聚合、跳过无卡会话，金额只算已有价目的部分并保留 unknownCalls', () => {
  const prices = [{ model: 'm1', input: 10, output: 20, cacheRead: 1, cacheWrite: 1 }]
  const sessions = [
    { taskId: 't-1', usage: [{ model: 'm1', input: 1000, output: 100, cacheRead: 500, cacheWrite: 0, total: 1600 }] },
    { taskId: 't-1', expert: 'qa', usage: [{ model: 'm1', input: 500, output: 50, cacheRead: 0, cacheWrite: 0, total: 550 }] },
    { taskId: 't-2', usage: [{ model: 'unknown-model', input: 2000, output: 100, cacheRead: 0, cacheWrite: 0, total: 2100 }] },
    { taskId: '', adHoc: true, usage: [{ model: 'm1', input: 9999, output: 9999, total: 19998 }] },
  ]
  const usage = collectBudgetUsage(sessions, prices)
  assert.equal(usage['t-1'].tokens, 2150)
  assert.equal(usage['t-1'].calls, 2)
  assert.equal(usage['t-1'].cost, 0.0185) // (1000*10 + 100*20 + 500*1 + 500*10 + 50*20) / 1,000,000 = 0.0185 元
  assert.equal(usage['t-2'].tokens, 2100)
  assert.equal(usage['t-2'].cost, 0)
  assert.equal(usage['t-2'].unknownCalls, 1)
  assert.equal(usage[''], undefined)
})

test('budget: 单卡优先，再看所属需求下所有卡；到达上限才停，低于或关闭都不停', () => {
  const tasks = [
    { id: 't-1', requirementId: 'req-1', status: 'dev' },
    { id: 't-2', requirementId: 'req-1', status: 'test' },
    { id: 't-3', requirementId: 'req-2', status: 'dev' },
    { id: 't-done', requirementId: 'req-1', status: 'done' },
  ]
  const usage = { 't-1': { tokens: 1500, cost: 1.5 }, 't-2': { tokens: 1600, cost: 2 }, 't-3': { tokens: 50, cost: 0.1 } }
  const task = tasks[0]
  assert.equal(budgetStopFor({ caps: {}, task, usageByTask: usage, tasks }), null, '没配预算不拦')
  assert.equal(budgetStopFor({ caps: { taskBudgetTokens: 1501 }, task, usageByTask: usage, tasks }), null, '未到线不拦')
  const byTask = budgetStopFor({ caps: { taskBudgetTokens: 1500 }, task, usageByTask: usage, tasks })
  assert.deepEqual([byTask.scope, byTask.metric, byTask.used, byTask.limit], ['task', 'tokens', 1500, 1500])
  assert.match(budgetBlockMessage(byTask), /本卡累计 1,500 tokens/)
  assert.match(budgetBlockMessage(byTask), /单卡Token预算/)

  const reqCap = budgetStopFor({ caps: { taskBudgetTokens: 9999, requirementBudgetTokens: 3000 }, task, usageByTask: usage, tasks })
  assert.deepEqual([reqCap.scope, reqCap.metric, reqCap.used, reqCap.limit], ['requirement', 'tokens', 3100, 3000], 't-done 也计入已消耗，不能因完成漏算')
  assert.match(budgetBlockMessage(reqCap), /所属需求累计 3,100 tokens/)
  const byYuan = budgetStopFor({ caps: { taskBudgetYuan: 1.5 }, task, usageByTask: usage, tasks })
  assert.equal(byYuan.metric, 'yuan')
  assert.match(budgetBlockMessage(byYuan), /¥1\.50/)
  assert.equal(budgetStopFor({ caps: { taskBudgetTokens: 1 }, task: { ...task, status: 'done' }, usageByTask: usage, tasks }), null)
})

test('budget-runtime: 到线把卡阻塞并写历史，重复调用不重复写；没配预算不读日志', async () => {
  const makeStore = costs => {
    const state = { config: { costs }, tasks: [{ id: 't-1', requirementId: 'req-1', status: 'dev', history: [], blocked: null }] }
    return { state, store: { snapshot: () => state, mutate: async fn => { fn(state); return state } } }
  }
  const off = makeStore({})
  let collected = 0
  const skipped = await enforceTaskBudget(off.store, off.state.tasks[0], {
    usageByTask: { 't-1': { tokens: 999999, cost: 999 } },
    collectSessionUsage: async () => { collected += 1; return [] },
  })
  assert.equal(skipped, null)
  assert.equal(collected, 0, '未配置硬预算时不应产生读取开销')

  const on = makeStore({ taskBudgetTokens: 1000 })
  const stop = await enforceTaskBudget(on.store, on.state.tasks[0], { usageByTask: { 't-1': { tokens: 1200, cost: 0 } } })
  assert.equal(stop.scope, 'task')
  assert.equal(on.state.tasks[0].blocked.by, '系统')
  assert.match(on.state.tasks[0].blocked.reason, /成本预算到上限，自动派单已停止/)
  assert.match(on.state.tasks[0].blockedReason, /单卡Token预算/)
  assert.equal(on.state.tasks[0].history.length, 1)
  assert.equal(on.state.tasks[0].history[0].by, '系统')
  const again = await enforceTaskBudget(on.store, on.state.tasks[0], { usageByTask: { 't-1': { tokens: 1200, cost: 0 } } })
  assert.equal(again.code, 'budget_exceeded')
  assert.equal(again.changed, false, '已阻塞的卡不重复写，但手动入口仍要被拦住')
  assert.equal(on.state.tasks[0].history.length, 1, '已阻塞的卡不再重复写历史')
})

test('budget-runtime: 会话读取按价格表短缓存；需求预算同样会拦', async () => {
  resetBudgetUsageCache()
  const state = {
    config: { costs: { requirementBudgetTokens: 2000, prices: [] } },
    tasks: [
      { id: 't-1', requirementId: 'req-1', status: 'dev', history: [], blocked: null },
      { id: 't-2', requirementId: 'req-1', status: 'dev', history: [], blocked: null },
    ],
  }
  const store = { snapshot: () => state, mutate: async fn => { fn(state); return state } }
  let calls = 0
  const collect = async () => {
    calls += 1
    return [
      { taskId: 't-1', usage: [{ model: 'm', input: 900, output: 200, cacheRead: 0, cacheWrite: 0, total: 1100 }] },
      { taskId: 't-2', usage: [{ model: 'm', input: 900, output: 200, cacheRead: 0, cacheWrite: 0, total: 1100 }] },
    ]
  }
  const first = await enforceTaskBudget(store, state.tasks[0], { collectSessionUsage: collect, maxAgeMs: 60_000 })
  assert.equal(first.scope, 'requirement')
  assert.equal(first.used, 2200)
  assert.equal(state.tasks[0].blocked.by, '系统')
  await enforceTaskBudget(store, state.tasks[1], { collectSessionUsage: collect, maxAgeMs: 60_000 })
  assert.equal(calls, 1, '同一轮里的第二张卡命中短缓存，不重新扫目录')
  assert.equal(state.tasks[1].blocked.by, '系统')
  resetBudgetUsageCache()
})

test('budget-runtime: 读不到相关会话日志时 fail-closed，不冒充用量为 0；无关卡的坏日志不牵连', async () => {
  const makeStore = () => {
    const state = {
      config: { costs: { taskBudgetTokens: 100 } },
      tasks: [{ id: 't-1', requirementId: '', status: 'dev', history: [], blocked: null }],
    }
    return { state, store: { snapshot: () => state, mutate: async fn => { fn(state); return state } } }
  }
  resetBudgetUsageCache()
  const throwing = makeStore()
  const broken = await enforceTaskBudget(throwing.store, throwing.state.tasks[0], {
    collectSessionUsage: async () => { throw new Error('spawn zstd ENOENT') },
  })
  assert.equal(broken.code, 'budget_unavailable')
  assert.match(broken.reason, /成本预算无法核对/)
  assert.match(throwing.state.tasks[0].blocked.reason, /zstd ENOENT/)
  assert.equal(throwing.state.tasks[0].history.length, 1)

  resetBudgetUsageCache()
  const relevant = makeStore()
  const report = await enforceTaskBudget(relevant.store, relevant.state.tasks[0], {
    collectSessionUsage: async () => ({ sessions: [], errors: [{ taskId: 't-1', message: 'corrupt log' }] }),
  })
  assert.equal(report.code, 'budget_unavailable')
  assert.match(report.reason, /corrupt log/)

  resetBudgetUsageCache()
  const unrelated = makeStore()
  const ignored = await enforceTaskBudget(unrelated.store, unrelated.state.tasks[0], {
    collectSessionUsage: async () => ({
      sessions: [{ taskId: 't-1', usage: [{ model: 'm', input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 }] }],
      errors: [{ taskId: 't-other', message: 'old corrupt log' }, { taskId: '', adHoc: true, message: 'chat log' }],
    }),
  })
  assert.equal(ignored, null, '无关卡/聊天的坏日志不拦这张卡')
  assert.equal(unrelated.state.tasks[0].blocked, null)
  resetBudgetUsageCache()
})

test('dispatch-order: 阻塞卡不占专家并发额度，不会饿死后面的可派卡', () => {
  const ownerA = { expert: { id: 'expert-a' } }
  const tasks = [
    { id: 'a1', code: 'A1', status: 'dev', priority: 'normal', createdAt: 1, blocked: { reason: '预算' } },
    { id: 'a2', code: 'A2', status: 'dev', priority: 'normal', createdAt: 2, blocked: null },
    { id: 'a3', code: 'A3', status: 'dev', priority: 'normal', createdAt: 3, blocked: null },
  ]
  const plan = planDispatch({}, tasks, { limit: 1, ownerOf: () => ownerA, running: new Map() })
  assert.deepEqual(plan.map(item => item.id), ['a1', 'a2'], 'a1 留给 tick 判条件解除，但不占额度；a2 仍能进计划')
})

test('launch 入口也过预算闸门（手动 / @ / 解除阻塞后的派单共用）', { skip: typeof zlib.zstdCompressSync !== 'function' && '这个 Node 没有 zstd' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-studio-budget-launch-'))
  const previousHome = process.env.DSH_HOME
  const sessionDir = join(dir, 'sessions', 'ws', 'studio-t-1-dev')
  mkdirSync(sessionDir, { recursive: true })
  const lines = [
    JSON.stringify({ type: 'assistant/message', data: { model: 'm', usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 100 } } }),
  ]
  writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
  process.env.DSH_HOME = dir
  resetBudgetUsageCache()
  try {
    const task = { id: 't-1', code: 'DEV-001', title: '卡', status: 'dev', role: 'dev', blocked: null, history: [] }
    const state = { config: { costs: { taskBudgetTokens: 50, prices: [] } }, tasks: [task] }
    const store = { snapshot: () => state, mutate: async fn => { fn(state); return state } }
    await assert.rejects(
      () => Dispatcher.prototype.launch.call({ store }, task, { id: 'dev', label: '开发中' }, 't-1:dev:manual'),
      error => /成本预算到上限/.test(String(error?.message ?? error)),
    )
    assert.equal(task.blocked?.by, '系统')
    assert.match(task.blocked.reason, /单卡Token预算/)
    task.blocked = null
    task.blockedReason = ''
    let launched = 0
    await Dispatcher.prototype.dispatchCard.call(
      { store, launch: async () => { launched += 1 } },
      task, { id: 'dev', label: '开发中' }, 't-1:dev:k',
    )
    assert.equal(launched, 0, '自动派单路径也要在真正 launch 前被闸门拦下')
    assert.equal(task.blocked.by, '系统')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    resetBudgetUsageCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('接线：派单 tick 前会过预算闸门；studio_task_get / requirement_get 默认走精简视图', () => {
  const dispatcher = readFileSync(new URL('../src/host/dispatcher.js', import.meta.url), 'utf8')
  assert.match(dispatcher, /import \{ enforceTaskBudget \} from '\.\/budget-runtime\.js'/)
  assert.match(dispatcher, /async dispatchCard\(task, column, key, extra = \{\}\) \{\r?\n    if \(await enforceTaskBudget\(this\.store, task\) !== null\) return/)
  assert.match(dispatcher, /const budget = await enforceTaskBudget\(this\.store, task\); if \(budget !== null\) throw new Error/, 'launch 统一入口也要拦')
  const tools = readFileSync(new URL('../src/host/tools.js', import.meta.url), 'utf8')
  assert.match(tools, /return taskToolView\(task, args\)/)
  assert.match(tools, /return requirementToolView\(/)
  const panel = readFileSync(new URL('../web/src/studio/panels/platform.js', import.meta.url), 'utf8')
  for (const key of ['taskBudgetTokens', 'taskBudgetYuan', 'requirementBudgetTokens', 'requirementBudgetYuan']) {
    assert.ok(panel.includes(key), `费用设置面板要能配 ${key}`)
  }
})

test('studio_task_get 工具集成：默认精简，full:true 拿回完整记录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-studio-cost-gov-'))
  const store = new StudioStore(join(dir, 'state.json'), { dbFile: join(dir, 'state.db'), secrets: new SecretStore(join(dir, '.secrets.json')) })
  try {
    await store.ready
    const task = sampleTask()
    await store.mutate(state => { state.tasks.push(task) })
    const registered = []
    const ctx = { tools: { register: tool => { registered.push(tool); return () => {} } }, effect: () => () => {} }
    configureToolHost({
      toolOperator: () => '自检', toolLevel: () => 'read',
      checkToolAccess: () => ({ level: 'read', denial: null }), recordAudit: async () => {},
      publicConfig: config => config, getActiveDispatcher: () => undefined, getActiveSkills: () => undefined,
    })
    registerTools(ctx, store)
    const tool = registered.find(entry => entry.name === 'studio_task_get')
    assert.ok(tool !== undefined)
    const compact = await tool.execute({ id: 't-1' }, {})
    assert.equal(compact._view, 'compact')
    assert.equal(compact.artifacts[0].content, undefined)
    const full = await tool.execute({ id: 't-1', full: true }, {})
    assert.equal(full._view, undefined)
    assert.equal(full.artifacts[0].content.length, 50_000)
  } finally {
    store.db?.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('studio_requirement_get 工具集成：默认不返回需求文档/交付物正文，full:true 返回完整 rollup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-studio-req-compact-'))
  const store = new StudioStore(join(dir, 'state.json'), { dbFile: join(dir, 'state.db'), secrets: new SecretStore(join(dir, '.secrets.json')) })
  try {
    await store.ready
    const requirement = sanitizeRequirement({
      id: 'req-1', title: '（自检）需求', description: '描述', status: 'active',
      points: [{ id: 'p1', title: '功能', acceptance: [{ id: 'a1', text: '通过' }] }],
      docs: [{ id: 'd1', kind: 'prd', title: 'PRD', content: bigText('P', 50_000) }],
    })
    await store.mutate(state => {
      state.requirements.push(requirement)
      state.tasks.push({
        id: 't-1', code: 'DEV-001', title: '卡', type: 'dev', status: 'dev', role: 'dev', priority: 'normal',
        requirementId: 'req-1', pointId: 'p1', checklist: [], cases: [], comments: [], history: [],
        artifacts: [{ id: 'a1', kind: 'report', title: '报告', content: bigText('R', 30_000) }],
      })
    })
    const registered = []
    const ctx = { tools: { register: tool => { registered.push(tool); return () => {} } }, effect: () => () => {} }
    configureToolHost({
      toolOperator: () => '自检', toolLevel: () => 'read',
      checkToolAccess: () => ({ level: 'read', denial: null }), recordAudit: async () => {},
      publicConfig: config => config, getActiveDispatcher: () => undefined, getActiveSkills: () => undefined,
    })
    registerTools(ctx, store)
    const tool = registered.find(entry => entry.name === 'studio_requirement_get')
    const compact = await tool.execute({ id: 'req-1' }, {})
    assert.equal(compact._view, 'compact')
    assert.equal(compact.requirement.docs[0].content, undefined)
    assert.equal(compact.requirement.docs[0].contentLength, 50_000)
    assert.equal(compact.artifacts[0].content, undefined)
    assert.ok(compact.matrix !== undefined && compact.progress !== undefined, '矩阵与门禁进度必须保留')
    const full = await tool.execute({ id: 'req-1', full: true }, {})
    assert.equal(full.requirement.docs[0].content.length, 50_000)
    assert.equal(full.artifacts[0].content.length, 30_000)
  } finally {
    store.db?.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})
