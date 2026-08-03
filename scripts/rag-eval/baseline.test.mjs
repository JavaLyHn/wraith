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

test('不同候选深度的未命中或名次变化不计作逐题升降', () => {
  // 旧版允许只查前五名，第八名可能从未变动。
  const now = make('a', [8, 2])
  for (const topK of [5, 20, null]) {
    const diff = compare(make('a', [null, 1], topK), now)
    assert.deepEqual(diff, { better: 0, worse: 0, same: 0, unknown: 2, deltas: [], total: null })
  }
  assert.equal(compare(make('a', [null], 5), make('a', [1], 5)).unknown, 1)
})

test('损坏的基线名次与真正的未命中分开，其他题目仍可比较', () => {
  const old = make('a', [null, null, 0, -1, 1.5, '3', 11, 4, null])
  old.rows[0].returned = 0
  delete old.rows[1].rank
  old.rows[7].returned = 3
  old.rows[8].returned = -1
  const diff = compare(old, make('a', Array(9).fill(1)))
  assert.equal(diff.unknown, 8)
  assert.equal(diff.better, 1)
  assert.deepEqual(diff.deltas, [['↑', '题0', null, 1]])
  assert.equal(diff.total, null)
})

test('旧报告中同一问题有多条名次时，不能任取最后一条当基线', () => {
  const old = make('a', [1, 2, 8])
  old.rows[2].q = '题0'
  const diff = compare(old, make('b', [4, 1]))
  assert.equal(diff.unknown, 1)
  assert.deepEqual(diff.deltas, [['↑', '题1', 2, 1]])
})
