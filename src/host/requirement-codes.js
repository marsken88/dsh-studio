// 需求编号的规则都在这里（纯函数）：
//
//   - 挂了项目、且项目配了 key：`REQ-<年>-<KEY>-<序号>`，例如 `REQ-2026-FP-001`。
//     每个项目自己从 001 起号，互不撞号、互不顶高；
//   - 没挂项目、或项目没配 key：`REQ-<年>-<序号>`，例如 `REQ-2026-001`（老的全局序号，兼容保留）。
//
// 为什么单独一个模块：domain.js 有 2000 行闸门（本模块出现前它已经 1998 行），
// 而且「建号」和「老库重编号」必须共用同一套规则，散在两处迟早漂成两个版本。
// 建号口只有一个（nextRequirementCode，requirement_save 新建/补号、store 加载补号都走它），
// 迁移口只有一个（migrateRequirementCodes，store 加载时 schema 9 → 10 跑一次）。
// 需求卡的编号（`<需求编号>-NN`）在 task-code.js，它把需求编号整段当 base，天然兼容新格式。

/** 项目 key 归一：大写字母数字、最长 12 位（与 sanitizeWorkProjects 的 key 同规则）。 */
export function requirementCodeKey(raw) {
  return String(raw ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12)
}

/** 项目 id → 项目 key。找不到项目、项目没配 key、没挂项目都返回 ''（走老的全局序号）。 */
export function projectCodeKey(projects, projectId) {
  const id = String(projectId ?? '')
  if (id === '') return ''
  const project = (Array.isArray(projects) ? projects : []).find(item => String(item?.id ?? '') === id)
  return requirementCodeKey(project?.key)
}

/** 下一条需求的编号：项目有 key 走 `REQ-2026-FP-001`（每项目每年独立序号），没有走 `REQ-2026-001`（全局序号）。
 *
 *  老的全局式 `REQ-<年>-\d+` 不会误捡带 key 的编号（`FP-001` 不是纯数字），
 *  反过来带 key 的序号也不会被别的项目的老编号顶高——两个方向都靠正则的锚点保证。 */
export function nextRequirementCode(requirements, projects, projectId) {
  const year = new Date().getFullYear()
  const key = projectCodeKey(projects, projectId)
  const pattern = new RegExp(key === '' ? `^REQ-${year}-(\\d+)$` : `^REQ-${year}-${key}-(\\d+)$`)
  let max = 0
  for (const req of Array.isArray(requirements) ? requirements : []) {
    const match = pattern.exec(String(req?.code ?? ''))
    if (match !== null) max = Math.max(max, Number(match[1]))
  }
  const seq = String(max + 1).padStart(3, '0')
  return key === '' ? `REQ-${year}-${seq}` : `REQ-${year}-${key}-${seq}`
}

/** 老库迁移（schema 9 → 10）：把全局编号的需求重编成带项目 key 的编号。
 *
 *  - 只动「挂了项目、且项目配了 key」的需求；没挂项目的、项目没配 key 的编号一律不碰。
 *  - 顺序按 `createdAt` 再按 `id`：同一份数据每次跑出来的编号一致（幂等，重启多少次都一样）。
 *  - 年份跟着老编号里的年份走（REQ-2026-019 → REQ-2026-FP-001）；老编号里没有年份就用当年。
 *  - 已经是新格式的不动，只把它的序号计入该年的上限——人工指定过的编号不会被顶掉，
 *    重编号从「已有最大序号 + 1」接着发，不会和存量撞号。
 *  - 返回本次真正改过编号的需求（{id, from, to}），调用方据此决定要不要落盘/提示。 */
export function migrateRequirementCodes(state) {
  const requirements = Array.isArray(state?.requirements) ? state.requirements : []
  const projects = Array.isArray(state?.config?.projects) ? state.config.projects : []
  const seenKeys = new Set()
  const changed = []
  for (const project of projects) {
    const key = requirementCodeKey(project?.key)
    if (key === '' || seenKeys.has(key)) continue
    seenKeys.add(key)
    const projectId = String(project?.id ?? '')
    const list = requirements.filter(req => String(req?.project ?? '') === projectId)
    if (list.length === 0) continue
    // 先数一遍该项目已占用的新格式序号：重编号从最大值往后发，绝不和存量撞号。
    const maxByYear = new Map()
    for (const req of list) {
      const match = /^REQ-(\d{4})-/.exec(String(req?.code ?? ''))
      if (match === null) continue
      const year = match[1]
      const keyed = new RegExp(`^REQ-${year}-${key}-(\\d{3})$`).exec(String(req.code))
      if (keyed !== null) maxByYear.set(year, Math.max(maxByYear.get(year) ?? 0, Number(keyed[1])))
    }
    const sorted = [...list].sort((a, b) => (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0)
      || String(a?.id ?? '').localeCompare(String(b?.id ?? '')))
    for (const req of sorted) {
      const code = String(req?.code ?? '')
      const yearMatch = /^REQ-(\d{4})-/.exec(code)
      const year = yearMatch !== null ? yearMatch[1] : String(new Date().getFullYear())
      const keyed = new RegExp(`^REQ-${year}-${key}-(\\d{3})$`).exec(code)
      if (keyed !== null) continue
      const seq = (maxByYear.get(year) ?? 0) + 1
      maxByYear.set(year, seq)
      const next = `REQ-${year}-${key}-${String(seq).padStart(3, '0')}`
      changed.push({ id: String(req?.id ?? ''), from: code, to: next })
      req.code = next
    }
  }
  return changed
}
