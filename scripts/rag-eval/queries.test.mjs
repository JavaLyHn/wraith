import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseQueries } from './queries.mjs'

const entry = { group: '规划', q: '哪些步骤可以执行？', path: 'plan/ExecutionPlan.java', method: 'getReadyTasks()' }

test('冻结 JSON 和带 BOM 的 CRLF JSONL 都可用', () => {
  const old = readFileSync(new URL('queryset.json', import.meta.url), 'utf8')
  assert.deepEqual(parseQueries(old, 'queryset.json'), JSON.parse(old).queries)
  const pairs = [entry, { ...entry, q: '未完成前置依赖时哪些任务会被拦住？' }]
  const data = '\uFEFF' + pairs.map(x => JSON.stringify(x)).join('\r\n\r\n') + '\r\n'
  assert.deepEqual(parseQueries(data, 'extended.jsonl'), pairs)
})

test('错误定位到行，拒绝重复、缺少目标和空集', () => {
  const one = JSON.stringify(entry)
  const load = s => parseQueries(s, 'extended.jsonl')
  assert.throws(() => load(one + '\n\n{'), /第 3 行/)
  assert.throws(() => load(one + '\n' + one), /第 2 行.*重复/)
  for (const field of Object.keys(entry)) {
    assert.throws(() => load(JSON.stringify({ ...entry, [field]: ' ' })), new RegExp(field))
  }
  assert.throws(() => load('  \n'), /空/)
  assert.throws(() => parseQueries('{"queries":[]}', 'old.json'), /空/)
})

test('旧版 JSON 在评分前拒绝无效的块名和方法字段，保留按路径匹配的题', () => {
  const pathOnly = { q: '任务类在哪里？', path: 'plan/Task.java', name: null }
  const load = fields => parseQueries(JSON.stringify({
    queries: [pathOnly, { q: '哪些步骤可以执行？', path: entry.path, ...fields }]
  }), 'old.json')
  assert.deepEqual(load({})[0], pathOnly)
  assert.throws(() => load({ name: 42 }), /第 2 题.*name/)
  assert.throws(() => load({ method: false }), /第 2 题.*method/)
  assert.throws(() => load({ method: '  ' }), /第 2 题.*method/)
})

test('两种查询集都去除组名两端空白，使列出的组可按完整名称选中', () => {
  const row = { ...entry, group: '  任务 规划\t' }
  const old = queries => parseQueries(JSON.stringify({ queries }), 'old.json')
  assert.equal(old([row])[0].group, '任务 规划')
  assert.equal(parseQueries(JSON.stringify(row), 'extended.jsonl')[0].group, '任务 规划')
  assert.equal(old([{ ...entry, group: '' }])[0].group, '')
  assert.throws(() => old([{ ...entry, group: ['规划'] }]), /第 1 题.*group/)
})
