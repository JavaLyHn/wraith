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
