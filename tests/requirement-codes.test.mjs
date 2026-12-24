// 需求编号区分项目（REQ-2026-FP-001）：纯函数规则 + store 启动迁移（schema 9 → 10）。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { migrateRequirementCodes, nextRequirementCode, projectCodeKey, requirementCodeKey } from '../src/host/requirement-codes.js'
import { SecretStore, StudioStore } from '../src/host/store.js'

const YEAR = new Date().getFullYear()

test('requirementCodeKey：大写、只留字母数字、最长 12 位', () => {
  assert.equal(requirementCodeKey('fp'), 'FP')
  assert.equal(requirementCodeKey(' amc '), 'AMC')
  assert.equal(requirementCodeKey('fp-x!'), 'FPX')
  assert.equal(requirementCodeKey(null), '')
  assert.equal(requirementCodeKey('abcdefghijklmno'), 'ABCDEFGHIJKL')
})

test('projectCodeKey：按项目 id 取 key；没项目/没 key/空 id 一律空串', () => {
  const projects = [{ id: 'proj-fp', key: 'FP' }, { id: 'proj-bare', key: '' }]
  assert.equal(projectCodeKey(projects, 'proj-fp'), 'FP')
  assert.equal(projectCodeKey(projects, 'proj-bare'), '')
  assert.equal(projectCodeKey(projects, 'proj-none'), '')
  assert.equal(projectCodeKey(projects, ''), '')
  assert.equal(projectCodeKey(null, 'proj-fp'), '')
})

test('nextRequirementCode：有 key 的项目按项目起号，各项目互不顶高', () => {
  const projects = [{ id: 'proj-fp', key: 'FP' }, { id: 'proj-amc', key: 'AMC' }]
  assert.equal(nextRequirementCode([], projects, 'proj-fp'), `REQ-${YEAR}-FP-001`)
  assert.equal(nextRequirementCode([{ code: `REQ-${YEAR}-FP-003` }], projects, 'proj-fp'), `REQ-${YEAR}-FP-004`)
  // AMC 的存量不顶高 FP，反之亦然；老的全局编号两边都不顶
  const reqs = [{ code: `REQ-${YEAR}-AMC-007` }, { code: `REQ-${YEAR}-FP-002` }, { code: `REQ-${YEAR}-005` }]
  assert.equal(nextRequirementCode(reqs, projects, 'proj-fp'), `REQ-${YEAR}-FP-003`)
  assert.equal(nextRequirementCode(reqs, projects, 'proj-amc'), `REQ-${YEAR}-AMC-008`)
  // 999 → 1000 进位
  assert.equal(nextRequirementCode([{ code: `REQ-${YEAR}-FP-999` }], projects, 'proj-fp'), `REQ-${YEAR}-FP-1000`)
})

test('nextRequirementCode：没挂项目/项目没 key 走老的全局序号，且不被带 key 编号顶高', () => {
  const projects = [{ id: 'proj-fp', key: 'FP' }]
  assert.equal(nextRequirementCode([], projects, ''), `REQ-${YEAR}-001`)
  assert.equal(nextRequirementCode([], projects, 'proj-none'), `REQ-${YEAR}-001`)
  const reqs = [{ code: `REQ-${YEAR}-005` }, { code: `REQ-${YEAR}-FP-009` }]
  assert.equal(nextRequirementCode(reqs, projects, ''), `REQ-${YEAR}-006`)
})

test('migrateRequirementCodes：老全局编号按项目重编，顺序按 createdAt+id，年份跟老编号走', () => {
  const state = {
    config: { projects: [{ id: 'proj-amc', key: 'AMC' }, { id: 'proj-fp', key: 'FP' }] },
    requirements: [
      { id: 'req-b', code: 'REQ-2026-002', project: 'proj-fp', createdAt: 2000 },
      { id: 'req-a', code: 'REQ-2026-001', project: 'proj-amc', createdAt: 1000 },
      { id: 'req-c', code: 'REQ-2026-003', project: 'proj-fp', createdAt: 3000 },
      { id: 'req-d', code: 'REQ-2025-004', project: 'proj-fp', createdAt: 4000 },
    ],
  }
  const changed = migrateRequirementCodes(state)
  const byId = Object.fromEntries(changed.map(item => [item.id, item]))
  assert.equal(byId['req-a'].to, 'REQ-2026-AMC-001')
  assert.equal(byId['req-b'].to, 'REQ-2026-FP-001')
  assert.equal(byId['req-c'].to, 'REQ-2026-FP-002')
  // 年份跟老编号里的年份走，不硬套当年
  assert.equal(byId['req-d'].to, 'REQ-2025-FP-001')
  assert.equal(state.requirements.find(req => req.id === 'req-a').code, 'REQ-2026-AMC-001')
  // 幂等：第二次跑一个都不改
  assert.deepEqual(migrateRequirementCodes(state), [])
  assert.equal(state.requirements.find(req => req.id === 'req-c').code, 'REQ-2026-FP-002')
})

test('migrateRequirementCodes：没挂项目/项目没 key 的一律不碰', () => {
  const state = {
    config: { projects: [{ id: 'proj-fp', key: 'FP' }, { id: 'proj-bare', key: '' }] },
    requirements: [
      { id: 'req-1', code: 'REQ-2026-001', project: '', createdAt: 1000 },
      { id: 'req-2', code: 'REQ-2026-002', project: 'proj-bare', createdAt: 2000 },
      { id: 'req-3', code: 'REQ-2026-003', project: 'proj-none', createdAt: 3000 },
    ],
  }
  assert.deepEqual(migrateRequirementCodes(state), [])
  assert.deepEqual(state.requirements.map(req => req.code), ['REQ-2026-001', 'REQ-2026-002', 'REQ-2026-003'])
})

test('migrateRequirementCodes：已有人工指定过的新格式编号只计入上限，不撞号不顶掉', () => {
  const state = {
    config: { projects: [{ id: 'proj-fp', key: 'FP' }] },
    requirements: [
      { id: 'req-x', code: `REQ-${YEAR}-FP-005`, project: 'proj-fp', createdAt: 1000 },
      { id: 'req-y', code: `REQ-${YEAR}-002`, project: 'proj-fp', createdAt: 2000 },
    ],
  }
  const changed = migrateRequirementCodes(state)
  assert.equal(changed.length, 1)
  assert.equal(changed[0].id, 'req-y')
  // 从存量最大序号 005 往后发，不占用 005
  assert.equal(changed[0].to, `REQ-${YEAR}-FP-006`)
  assert.equal(state.requirements.find(req => req.id === 'req-x').code, `REQ-${YEAR}-FP-005`)
})

test('migrateRequirementCodes：老编号里没有年份用当年；两个项目撞同一个 key 只认第一个', () => {
  const state = {
    config: { projects: [{ id: 'proj-fp', key: 'FP' }, { id: 'proj-fp2', key: 'fp' }] },
    requirements: [
      { id: 'req-1', code: 'OLD-CODE', project: 'proj-fp', createdAt: 1000 },
      { id: 'req-2', code: `REQ-${YEAR}-001`, project: 'proj-fp', createdAt: 2000 },
      { id: 'req-3', code: `REQ-${YEAR}-002`, project: 'proj-fp2', createdAt: 3000 },
    ],
  }
  const changed = migrateRequirementCodes(state)
  assert.equal(state.requirements.find(req => req.id === 'req-1').code, `REQ-${YEAR}-FP-001`)
  assert.equal(state.requirements.find(req => req.id === 'req-2').code, `REQ-${YEAR}-FP-002`)
  // 第二个项目的 key 归一后与第一个重复：跳过，编号不重编
  assert.equal(state.requirements.find(req => req.id === 'req-3').code, `REQ-${YEAR}-002`)
  assert.equal(changed.length, 2)
})

test('store 启动迁移：schema 9 的老库重编号，需求卡编号跟着走，重启幂等', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-studio-reqcodes-'))
  const dbFile = join(dir, 'dsh-studio.db')
  const secrets = () => new SecretStore(join(dir, '.secrets.json'))
  const open = () => new StudioStore(join(dir, 'dsh-studio.json'), { dbFile, secrets: secrets() })
  try {
    const first = open()
    await first.ready
    // 模拟 schema=9 的老库：全局编号 + 老库需求的卡号（<老编号>-NN）
    await first.mutate(state => {
      state.config.schema = 9
      state.config.projects = [{ id: 'proj-amc', name: 'AMC', key: 'AMC' }, { id: 'proj-fp', name: 'FP', key: 'FP' }]
      state.requirements = [
        { id: 'req-a', title: '甲', code: 'REQ-2026-001', project: 'proj-amc', createdAt: 1000 },
        { id: 'req-b', title: '乙', code: 'REQ-2026-002', project: 'proj-fp', createdAt: 2000 },
      ]
      state.tasks = [
        { id: 'task-1', title: '卡甲', type: 'requirement', code: 'REQ-2026-001-01', requirementId: 'req-a', createdAt: 1000 },
        { id: 'task-2', title: '卡乙', type: 'requirement', code: 'REQ-2026-002-01', requirementId: 'req-b', createdAt: 2000 },
        { id: 'task-3', title: '开发丙', type: 'dev', code: 'DEV-001', requirementId: 'req-b', createdAt: 2000 },
      ]
    })
    first.db?.close?.()

    const second = open()
    await second.ready
    const after = second.snapshot()
    assert.equal(after.config.schema, 10)
    assert.equal(after.requirements.find(req => req.id === 'req-a').code, 'REQ-2026-AMC-001')
    assert.equal(after.requirements.find(req => req.id === 'req-b').code, 'REQ-2026-FP-001')
    // 需求卡编号跟着需求编号重发；DEV 卡不动
    assert.equal(after.tasks.find(task => task.id === 'task-1').code, 'REQ-2026-AMC-001-01')
    assert.equal(after.tasks.find(task => task.id === 'task-2').code, 'REQ-2026-FP-001-01')
    assert.equal(after.tasks.find(task => task.id === 'task-3').code, 'DEV-001')
    second.db?.close?.()

    // 幂等：再重启一次，编号一个都不变
    const third = open()
    await third.ready
    const again = third.snapshot()
    assert.deepEqual(again.requirements.map(req => req.code), ['REQ-2026-AMC-001', 'REQ-2026-FP-001'])
    assert.deepEqual(again.tasks.map(task => task.code), ['REQ-2026-AMC-001-01', 'REQ-2026-FP-001-01', 'DEV-001'])
    third.db?.close?.()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
})
