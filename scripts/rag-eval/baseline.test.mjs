import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compare } from './baseline.mjs'

const make = (md5, ranks, topK = 10) => ({
  querysetMd5: md5, topK, rows: ranks.map((rank, i) => ({ q: '题' + i, rank, path: 'agent/Agent.java', method: 'run(String)' }))
})

test('基线为零时只报告绝对差，十名开外按未命中处理', () => {
  const old = make('a', [null, 11], 15)
  const now = make('a', [1, null], 15)
  const diff = compare(old, now)
  assert.deepEqual(diff.deltas, [['↑', '题0', null, 1]])
  assert.equal(diff.same, 1)
  assert.equal(diff.total.before, 0)
  assert.equal(diff.total.after, 0.5)
  assert.equal(diff.total.relative, null)
})

test('新题、同问异答和不同候选深度都不比较总分', () => {
  const old = make('a', [2, 1, 3])
  const now = make('b', [1, 4, 6, 5])
  now.rows[1].method = 'run()'
  const diff = compare(old, now)
  assert.equal(diff.total, null)
  assert.deepEqual(diff.deltas, [['↑', '题0', 2, 1], ['↓', '题2', 3, 6]])
  assert.equal(diff.unknown, 2)
  assert.equal(compare(old, make('a', [1, 1, 1], 20)).total, null)
})

test('兼容同一查询集的旧版报告，换题后跳过无法核实答案的行', () => {
  const old = { querysetMd5: 'a', topK: 10, rows: [{ q: '题0', rank: 2 }] }
  assert.equal(compare(old, make('a', [1])).total.relative, 100)
  assert.equal(compare(old, make('b', [1])).unknown, 1)
})
