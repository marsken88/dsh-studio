/* 给 agent 读的紧凑视图：默认返回“知道要做什么”所需的最小集，避免把整份交付物/历史再灌回上下文。
 *
 * 为什么在工具出口做：studio_task_get / studio_requirement_get 每次接手都会读一遍，
 * 大段交付物正文、40 条用例的完整执行明细、testRuns 与 tokenMeasurement 原样返回时，
 * 每接手一次就重复烧一次上下文。读原文是低频动作，按需显式请求即可。
 */

const clampCount = (value, fallback, max) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(0, Math.min(max, Math.trunc(number)))
}

const clip = (value, max) => {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

const tail = (list, limit) => (limit <= 0 ? [] : (Array.isArray(list) ? list : []).slice(-limit))

const commentView = (list, limit) => {
  const all = Array.isArray(list) ? list : []
  const shown = tail(all, limit).map(entry => {
    if (entry === null || typeof entry !== 'object') return entry
    const { body, ...meta } = entry
    return { ...meta, body: clip(body, 1500) }
  })
  return { shown, total: all.length, omitted: Math.max(0, all.length - shown.length) }
}

const historyView = (list, limit) => {
  const all = Array.isArray(list) ? list : []
  const shown = tail(all, limit).map(entry => (entry !== null && typeof entry === 'object'
    ? { ...entry, note: clip(entry.note, 300) }
    : entry))
  return { shown, total: all.length, omitted: Math.max(0, all.length - shown.length) }
}

const artifactViews = (list, args) => {
  const items = Array.isArray(list) ? list : []
  const wanted = args.artifactId === undefined ? '' : String(args.artifactId)
  return items.map(artifact => {
    const source = artifact !== null && typeof artifact === 'object' ? artifact : {}
    const content = String(source.content ?? '')
    const include = args.includeArtifactContent === true || (wanted !== '' && String(source.id ?? '') === wanted)
    if (args.full === true) return source
    const { content: _content, ...meta } = source
    return include
      ? { ...meta, contentLength: content.length, content }
      : { ...meta, contentLength: content.length }
  })
}

const lastRunView = run => {
  if (run === null || run === undefined || typeof run !== 'object') return null
  return {
    at: Number(run.at) || 0,
    ok: run.ok === true,
    status: Number(run.status) || 0,
    ms: Number(run.ms) || 0,
    error: clip(run.error, 200),
  }
}

const caseView = item => {
  if (item === null || typeof item !== 'object') return item
  const { http, shell, db, browser, steps, preconditions, lastRun, ...rest } = item
  const executable = Boolean(http || shell || db || browser)
  const last = lastRunView(lastRun)
  return {
    ...rest,
    preconditions: clip(preconditions, 300),
    stepsCount: Array.isArray(steps) ? steps.length : 0,
    executable,
    ...(last === null ? {} : { lastRun: last }),
  }
}

const tokenUsageView = insight => {
  const usage = insight?.data?.anchor?.usage
  if (usage === null || usage === undefined || typeof usage !== 'object') return null
  const total = Number(usage.totalTokens) || 0
  if (total <= 0) return null
  return {
    total,
    input: Number(usage.inputTokens) || 0,
    output: Number(usage.outputTokens) || 0,
    cacheRead: Number(usage.cacheReadTokens) || 0,
    at: Number(insight.at) || 0,
  }
}

/** studio_task_get：默认精简，full:true 返回库里原样的完整任务。 */
export function taskToolView(task, args = {}) {
  if (args.full === true) return task
  const commentLimit = clampCount(args.commentLimit, 8, 200)
  const historyLimit = clampCount(args.historyLimit, 5, 200)
  const feedLimit = clampCount(args.feedLimit, 0, 50)
  const {
    comments = [], checklist = [], cases = [], artifacts = [], history = [],
    insight, feed, testRuns,
    ...rest
  } = task ?? {}
  const comment = commentView(comments, commentLimit)
  const hist = historyView(history, historyLimit)
  const feedList = Array.isArray(feed) ? feed : []
  const feedShown = tail(feedList, feedLimit).map(entry => (entry !== null && typeof entry === 'object'
    ? { ...entry, body: clip(entry.body, 500) }
    : entry))
  const usage = tokenUsageView(insight)
  return {
    ...rest,
    _view: 'compact',
    checklist: (Array.isArray(checklist) ? checklist : []).map(item => ({ ...item, note: clip(item?.note, 300) })),
    cases: (Array.isArray(cases) ? cases : []).map(caseView),
    artifacts: artifactViews(artifacts, args),
    comments: comment.shown,
    commentsTotal: comment.total,
    commentsOmitted: comment.omitted,
    history: hist.shown,
    historyTotal: hist.total,
    historyOmitted: hist.omitted,
    feedTotal: feedList.length,
    ...(feedLimit > 0 ? { feed: feedShown } : {}),
    testRunsTotal: Array.isArray(testRuns) ? testRuns.length : 0,
    ...(usage === null ? {} : { tokenUsage: usage }),
  }
}

/** studio_requirement_get：默认精简 rollup，full:true 返回原有完整对象（含全部正文）。 */
export function requirementToolView(payload, args = {}) {
  if (args.full === true) return payload
  const { requirement, tasks = [], artifacts = [], ...rest } = payload ?? {}
  const req = requirement !== null && typeof requirement === 'object' ? requirement : {}
  const { docs = [], comments = [], history = [], ...reqRest } = req
  const commentLimit = clampCount(args.commentLimit, 6, 200)
  const historyLimit = clampCount(args.historyLimit, 5, 200)
  const comment = commentView(comments, commentLimit)
  const hist = historyView(history, historyLimit)
  return {
    ...rest,
    _view: 'compact',
    requirement: {
      ...reqRest,
      docs: (Array.isArray(docs) ? docs : []).map(doc => {
        const source = doc !== null && typeof doc === 'object' ? doc : {}
        const content = String(source.content ?? '')
        const { content: _content, ...meta } = source
        const include = args.docId !== undefined && String(source.id ?? '') === String(args.docId)
        return { ...meta, contentLength: content.length, ...(include ? { content } : {}) }
      }),
      comments: comment.shown,
      commentsTotal: comment.total,
      commentsOmitted: comment.omitted,
      history: hist.shown,
      historyTotal: hist.total,
      historyOmitted: hist.omitted,
    },
    tasks: (Array.isArray(tasks) ? tasks : []).map(task => ({
      id: task.id,
      code: task.code,
      title: task.title,
      status: task.status,
      role: task.role,
      type: task.type,
      pointId: task.pointId,
      parent: task.parent,
      blocked: task.blocked !== null && task.blocked !== undefined,
      blockedReason: task.blockedReason ?? '',
      updatedAt: task.updatedAt,
    })),
    artifacts: artifactViews(artifacts, args),
  }
}
