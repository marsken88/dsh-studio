// 运行时技能核对（issue #289）。
//
// 两套目录语义要分开：Studio 自有库物化目录（onDisk）≠ 宿主 skills 服务聚合的运行时注册表
// （runtimeSkills）。这份测试盯四件事：
//   ① 四种状态 ok / partial / unavailable / error 都在，incomplete 不丢已观察到的名字；
//   ② 错误只回 code，不把消息（常带绝对路径）带出去；
//   ③ 宿主服务缺失 / 抛错 / 形状不对时 GET /skills 仍 200，onDisk 语义不变；
//   ④ 正名是 materializedRoots()，visibleRoots() 只作为兼容 alias 保留。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  RUNTIME_SKILLS_LAYER,
  RUNTIME_SKILLS_STATUSES,
  readRuntimeSkills,
  runtimeSkillErrorCode,
  runtimeSkillRow,
  runtimeSkillsView,
} from '../src/host/skills-runtime.js'
import { configureSkillsRoutes, handleSkillsRoute } from '../src/host/routes/skills.js'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (file) => readFileSync(join(repo, file), 'utf8')

/** 一条宿主 SkillSummary 的形状（字段来自 cordis Service 契约）。 */
function summary(name, extra = {}) {
  return {
    name,
    description: `${name} skill`,
    whenToUse: '当需要时',
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'user-dsh',
    provider: 'skills-manager',
    path: `C:/Users/hp/.trae-cn/skills/${name}/SKILL.md`,
    ...extra,
  }
}

function snapshot(skills, complete = true) {
  return { complete, skills }
}

test('runtimeSkills: 四个状态都在，默认读全局/host 层', () => {
  assert.deepEqual(RUNTIME_SKILLS_STATUSES, ['ok', 'partial', 'unavailable', 'error'])
  assert.equal(RUNTIME_SKILLS_LAYER, 'global')
})

test('runtimeSkills: 宿主没有 skills 服务 → unavailable，不是错误也不是 500', async () => {
  const view = await readRuntimeSkills(undefined)
  assert.equal(view.status, 'unavailable')
  assert.equal(view.complete, false)
  assert.equal(view.layer, 'global')
  assert.deepEqual(view.skills, [])
  assert.equal(view.count, 0)
  assert.equal(view.error, null)
  assert.ok(RUNTIME_SKILLS_STATUSES.includes(view.status))
})

test('runtimeSkills: 服务没有 snapshot() → unavailable + snapshot_missing', async () => {
  const view = await readRuntimeSkills({ list: async () => [] })
  assert.equal(view.status, 'unavailable')
  assert.deepEqual(view.error, { code: 'snapshot_missing' })
})

test('runtimeSkills: snapshot() 抛错 → error，只回 code、不带消息里的绝对路径', async () => {
  const failure = Object.assign(new Error('EACCES: open C:/Users/hp/private/secret'), { code: 'EACCES' })
  const view = await readRuntimeSkills({ snapshot: async () => { throw failure } })
  assert.equal(view.status, 'error')
  assert.deepEqual(view.error, { code: 'EACCES' })
  assert.ok(!JSON.stringify(view).includes('C:/Users/hp/private'))
  assert.ok(!JSON.stringify(view).includes('secret'))
})

test('runtimeSkills: 无 code 的普通错误 → runtime_unavailable，仍不回显消息', async () => {
  const view = await readRuntimeSkills({ snapshot: async () => { throw new Error('boom at C:/Users/hp/private') } })
  assert.equal(view.status, 'error')
  assert.deepEqual(view.error, { code: 'runtime_unavailable' })
  assert.ok(!JSON.stringify(view).includes('private'))
})

test('runtimeSkills: 自定义错误名仍作为码；默认 "Error" 不算码', () => {
  assert.equal(runtimeSkillErrorCode(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })), 'ETIMEDOUT')
  assert.equal(runtimeSkillErrorCode(Object.assign(new Error('x'), { name: 'AbortError' })), 'AbortError')
  assert.equal(runtimeSkillErrorCode(new Error('x')), 'runtime_unavailable')
  assert.equal(runtimeSkillErrorCode(undefined), 'runtime_unavailable')
})

test('runtimeSkills: complete:false → partial，已观察到的技能名一个不丢', async () => {
  const view = await readRuntimeSkills({ snapshot: async () => snapshot([summary('release-merge-mr')], false) })
  assert.equal(view.status, 'partial')
  assert.equal(view.complete, false)
  assert.equal(view.count, 1)
  assert.deepEqual(view.skills.map((row) => row.name), ['release-merge-mr'])
  assert.match(view.note, /complete:false/)
})

test('runtimeSkills: complete:true → ok，字段按宿主 SkillSummary 原样收敛', async () => {
  const view = await readRuntimeSkills({ snapshot: async () => snapshot([summary('release-merge-mr')]) })
  assert.equal(view.status, 'ok')
  assert.equal(view.complete, true)
  assert.equal(view.count, 1)
  assert.deepEqual(view.skills[0], {
    name: 'release-merge-mr',
    description: 'release-merge-mr skill',
    whenToUse: '当需要时',
    source: 'user-dsh',
    provider: 'skills-manager',
    invocation: { modelInvocable: true, userInvocable: true },
    path: 'C:/Users/hp/.trae-cn/skills/release-merge-mr/SKILL.md',
  })
})

test('runtimeSkills: 只把显式给过的 scope/cwd/signal 转给宿主 snapshot()', async () => {
  const seen = []
  const service = { snapshot: async (options) => { seen.push(options); return snapshot([]) } }
  await readRuntimeSkills(service)
  await readRuntimeSkills(service, { scope: { id: 's1' }, cwd: '/repo', signal: 'sig' })
  await readRuntimeSkills(service, { cwd: '', scope: undefined })
  assert.deepEqual(seen, [{}, { scope: { id: 's1' }, cwd: '/repo', signal: 'sig' }, {}])
})

test('runtimeSkills: 形状不对（null / 数组 / 没有 skills 数组）→ bad_snapshot', () => {
  for (const input of [{}, { snapshot: null }, { snapshot: [] }, { snapshot: { complete: true } }, { snapshot: { skills: 'nope' } }]) {
    const view = runtimeSkillsView(input)
    assert.equal(view.status, 'error')
    assert.deepEqual(view.error, { code: 'bad_snapshot' })
  }
})

test('runtimeSkills: 坏行与环境字段被清洗，同名只留第一条', () => {
  const view = runtimeSkillsView({
    snapshot: snapshot([
      null,
      { name: '' },
      { name: '   ' },
      summary('release-merge-mr'),
      summary('release-merge-mr', { description: 'duplicate' }),
      { name: 'second', description: 'x'.repeat(400), source: 42, provider: null, invocation: null, path: 7 },
    ]),
  })
  assert.equal(view.count, 2)
  assert.deepEqual(view.skills.map((row) => row.name), ['release-merge-mr', 'second'])
  assert.equal(view.skills[0].description, 'release-merge-mr skill')
  assert.equal(view.skills[1].description.length, 300)
  assert.equal(view.skills[1].source, 'unknown')
  assert.equal(view.skills[1].provider, 'unknown')
  assert.equal(view.skills[1].path, null)
  assert.deepEqual(view.skills[1].invocation, { modelInvocable: false, userInvocable: false })
  assert.equal(runtimeSkillRow({ name: 'ok-name' }).path, null)
})

/** 让 GET /skills 走真实路由处理函数：只替换宿主能力，不碰 HTTP 与文件系统。 */
async function callSkillsRoute(extra = {}) {
  configureSkillsRoutes({
    isSkillName: () => true,
    readJsonBody: async () => ({}),
    sendJson: (res, status, payload) => { res.status = status; res.payload = payload },
    skillFromMarkdown: () => ({}),
    skillFromZip: async () => ({}),
    skillsRoot: () => 'C:/Users/hp/.dsh/skills',
    getSkills: () => ({
      list: () => [{ name: 'studio-owned', description: 'own', whenToUse: '', content: '', tags: [], projects: [], enabled: true, updatedAt: '' }],
      materializedRoots: async () => ['studio-owned'],
      // 旧名仍然在，路由不该再调它（避免把「运行时核对」又接回物化目录）。
      visibleRoots: async () => { throw new Error('route must call materializedRoots()') },
    }),
    getSkillService: () => undefined,
    ...extra,
  })
  const res = {}
  const handled = await handleSkillsRoute({
    method: 'GET',
    route: '/skills',
    req: {},
    res,
    store: { snapshot: () => ({ config: { experts: [] }, tasks: [] }) },
    url: new URL('http://example.test/studio-api/skills'),
  })
  return { handled, status: res.status, body: res.payload }
}

test('route /skills: runtimeSkills 列出聚合技能，onDisk 仍只反映自有库物化目录', async () => {
  const { handled, status, body } = await callSkillsRoute({
    getSkillService: () => ({ snapshot: async () => snapshot([summary('release-merge-mr')]) }),
  })
  assert.equal(handled, true)
  assert.equal(status, 200)
  assert.deepEqual(body.onDisk, ['studio-owned'])
  assert.equal(body.root, 'C:/Users/hp/.dsh/skills')
  assert.equal(body.skills.length, 1)
  assert.equal(body.runtimeSkills.status, 'ok')
  assert.deepEqual(body.runtimeSkills.skills.map((row) => row.name), ['release-merge-mr'])
})

test('route /skills: 宿主服务缺失时仍 200，runtimeSkills=unavailable', async () => {
  const { status, body } = await callSkillsRoute({ getSkillService: () => undefined })
  assert.equal(status, 200)
  assert.equal(body.runtimeSkills.status, 'unavailable')
  assert.deepEqual(body.onDisk, ['studio-owned'])
})

test('route /skills: 宿主服务抛错时仍 200，只带错误码', async () => {
  const { status, body } = await callSkillsRoute({
    getSkillService: () => ({ snapshot: async () => { throw Object.assign(new Error('EACCES: C:/Users/hp/private'), { code: 'EACCES' }) } }),
  })
  assert.equal(status, 200)
  assert.equal(body.runtimeSkills.status, 'error')
  assert.deepEqual(body.runtimeSkills.error, { code: 'EACCES' })
  assert.ok(!JSON.stringify(body).includes('C:/Users/hp/private'))
})

test('route /skills: incomplete 时 partial 且保留已观察到的名字', async () => {
  const { status, body } = await callSkillsRoute({
    getSkillService: () => ({ snapshot: async () => snapshot([summary('release-merge-mr')], false) }),
  })
  assert.equal(status, 200)
  assert.equal(body.runtimeSkills.status, 'partial')
  assert.deepEqual(body.runtimeSkills.skills.map((row) => row.name), ['release-merge-mr'])
})

test('contract: materializedRoots 是正名，visibleRoots 只作兼容 alias；路由接的是宿主 skills 服务', () => {
  const index = read('index.js')
  assert.match(index, /async materializedRoots\(\)/)
  assert.ok(index.includes('async visibleRoots() { return this.materializedRoots() }'))
  assert.ok(index.includes("getSkillService: () => ctx.get?.('skills')"))

  const route = read('src/host/routes/skills.js')
  assert.ok(route.includes('host.getSkills().materializedRoots()'))
  assert.ok(route.includes('runtimeSkills: await readRuntimeSkills(host.getSkillService())'))
  assert.ok(!route.includes('visibleRoots('), '路由不该再调旧名')
})
