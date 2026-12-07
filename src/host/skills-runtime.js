// 运行时技能核对（issue #289）。
//
// 两套目录语义必须分开说，混在一起就会把「磁盘上没有」读成「运行时加载不到」：
//   1. Studio 自有技能库：JSON 台账 + 物化到 `<DSH_HOME>/skills/<name>/SKILL.md`。
//      `GET /skills` 的 `onDisk` 与 `SkillLibrary.materializedRoots()` 只回答这一件事：
//      自有库里的技能有没有落盘（面板用它显示「未落盘」）。
//   2. DSH 宿主 `skills` 服务：按层聚合 global/host、工作区、skills-manager 等来源，
//      才是 `skill` 工具真正能加载的注册表。它用 `snapshot()` 读，`list()` 会丢掉 complete。
// 以前 `visibleRoots()` 的注释把 1 写成了「运行时能看到什么」，于是看到自有库里没有
// `release-merge-mr` 就被当成运行时也不可加载。这里给 `/skills` 一个独立的只读视图
// `runtimeSkills`，`onDisk` 的语义和前端判据一概不动。
//
// 只依赖注入进来的宿主服务（`ctx.get('skills')`），不 import index.js，也不碰文件系统：
// 服务缺失、抛错、返回 incomplete 都只变成状态字段，绝不让 `/skills` 500。
// 省略 scope 时只保证全局/host 层，不代表所有工作区、agent 或 preset 级技能。

/** 这个视图读的是哪一层：没传 scope 时宿主只保证全局/host 层。 */
export const RUNTIME_SKILLS_LAYER = 'global'

/** 四个状态：读全了 / 有但不全 / 拿不到服务 / 读失败。 */
export const RUNTIME_SKILLS_STATUSES = ['ok', 'partial', 'unavailable', 'error']

/** 一次最多列这么多条，避免一个坏 provider 把响应撑爆。 */
const MAX_RUNTIME_SKILLS = 500

function text(value, limit) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, limit)
}

/**
 * 错误的**码**：`ENOENT` / `ETIMEDOUT` 这类。
 *
 * 消息本身一律不回显——它常常带着绝对路径与主机名，而这个响应是给面板做核对的。
 */
export function runtimeSkillErrorCode(error) {
  const code = typeof error?.code === 'string' ? error.code.trim() : ''
  if (/^[A-Za-z][A-Za-z0-9_.-]{0,40}$/.test(code)) return code
  const name = typeof error?.name === 'string' ? error.name.trim() : ''
  // 兜底错误名是 "Error"，它不携带信息，别当成码回显。
  if (name !== '' && name !== 'Error' && /^[A-Za-z][A-Za-z0-9_.-]{0,40}$/.test(name)) return name
  return 'runtime_unavailable'
}

/** 一条宿主 `SkillSummary` → 面板/脚本能直接比对的形状；坏行返回 undefined。 */
export function runtimeSkillRow(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const name = text(raw.name, 100)
  if (name === '') return undefined
  const invocation = raw.invocation !== null && typeof raw.invocation === 'object' ? raw.invocation : {}
  return {
    name,
    description: text(raw.description, 300),
    whenToUse: text(raw.whenToUse, 400),
    /** 宿主给出来源（project-dsh / user-agents / custom …），没给就写 unknown，不猜。 */
    source: text(raw.source, 60) || 'unknown',
    provider: text(raw.provider, 60) || 'unknown',
    invocation: {
      modelInvocable: invocation.modelInvocable === true,
      userInvocable: invocation.userInvocable === true,
    },
    /** 技能所在位置（宿主给的 path）；没有就是 null，不伪造。 */
    path: text(raw.path, 500) || null,
  }
}

/**
 * 把一个观测结果收敛成固定的视图：`{ layer, status, complete, skills, count, error, note }`。
 *
 * 四种输入：`{ missing: true, reason? }` / `{ error }` / `{ snapshot }` / 什么都没有（当坏形状）。
 * 纯函数，不做 IO，方便把「服务缺失 / 抛错 / incomplete / 形状不对」四种分支都钉在单测里。
 */
export function runtimeSkillsView(input = {}) {
  const base = {
    layer: RUNTIME_SKILLS_LAYER,
    status: 'ok',
    complete: false,
    skills: [],
    count: 0,
    error: null,
    note: '',
  }
  if (input?.missing === true) {
    return {
      ...base,
      status: 'unavailable',
      error: input.reason === 'snapshot_missing' ? { code: 'snapshot_missing' } : null,
      note: '宿主没有可用的 skills 服务：这里只能核对 Studio 自有库，运行时聚合来源未知',
    }
  }
  if (input?.error !== undefined) {
    return {
      ...base,
      status: 'error',
      error: { code: runtimeSkillErrorCode(input.error) },
      note: '读取宿主 skills 服务失败：只回错误码，不回显消息（消息里可能带绝对路径）',
    }
  }
  const snapshot = input?.snapshot
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot) || !Array.isArray(snapshot.skills)) {
    return {
      ...base,
      status: 'error',
      error: { code: 'bad_snapshot' },
      note: '宿主 skills 服务返回的形状不认识：需要 { skills: [...], complete: boolean }',
    }
  }
  const skills = []
  const seen = new Set()
  for (const raw of snapshot.skills.slice(0, MAX_RUNTIME_SKILLS)) {
    const row = runtimeSkillRow(raw)
    if (row === undefined || seen.has(row.name)) continue
    seen.add(row.name)
    skills.push(row)
  }
  const complete = snapshot.complete === true
  return {
    ...base,
    status: complete ? 'ok' : 'partial',
    complete,
    skills,
    count: skills.length,
    note: complete ? '' : '宿主报告发现未完成（complete:false）：这里只是已观察到的技能，可能不全',
  }
}

/**
 * 请求期读一次宿主 `skills` 服务：`snapshot()` 而不是 `list()`，因为后者丢掉 `complete`。
 *
 * 服务是可选依赖（`ctx.get('skills')` 可能返回 undefined）；任何异常都收敛成视图，
 * 调用方不需要 try/catch，`/skills` 也不会因此 500。
 */
export async function readRuntimeSkills(service, options = {}) {
  if (service === undefined || service === null) return runtimeSkillsView({ missing: true })
  if (typeof service.snapshot !== 'function') return runtimeSkillsView({ missing: true, reason: 'snapshot_missing' })
  const viewOptions = {}
  if (options.scope !== undefined) viewOptions.scope = options.scope
  if (typeof options.cwd === 'string' && options.cwd !== '') viewOptions.cwd = options.cwd
  if (options.signal !== undefined) viewOptions.signal = options.signal
  try {
    return runtimeSkillsView({ snapshot: await service.snapshot(viewOptions) })
  } catch (error) {
    return runtimeSkillsView({ error })
  }
}
