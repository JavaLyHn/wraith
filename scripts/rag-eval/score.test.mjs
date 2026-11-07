import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rankOf, summarize, summarizeGroups } from './score.mjs'

test('按完整组名分别计算指标，保留全组未命中和不同样本量', () => {
  const rows = [{ group: '会话存储', rank: 2 }, { group: '会话存储', rank: 1 },
    { group: '会话恢复', rank: null }, { group: '', rank: 11 }]
  const byGroup = summarizeGroups(rows)
  assert.equal(byGroup['会话存储'].n, 2)
  assert.equal(byGroup['会话存储'].MRR, 0.75)
  assert.equal(byGroup['会话恢复'].misses, 1)
  assert.equal(byGroup['会话恢复'].R10, 0)
  assert.equal(byGroup['未分组'].MRR, 0)
  assert.equal(summarize(rows).MRR, 0.375)
})

test('Top-K 放大后第 11 名仍在 MRR@10 和 R@10 以外', () => {
  const rows = [1, 3, 5, 10, 11, null].map(rank => ({ rank }))
  const scores = summarize(rows)
  assert.equal(scores.n, 6)
  assert.deepEqual([scores.R1, scores.R3, scores.R5, scores.R10], [100 / 6, 200 / 6, 50, 400 / 6])
  assert.equal(scores.MRR, (1 + 1 / 3 + 1 / 5 + 1 / 10) / 6)
  assert.equal(scores.misses, 2)
  assert.throws(() => summarize([]), /空/)
})

test('Windows 索引路径匹配仓库相对路径，跳过同文件的错误方法', () => {
  const target = { path: 'plan/ExecutionPlan.java', name: 'getReadyTasks' }
  const filePath = String.raw`D:\work\plan\ExecutionPlan.java`
  const matches = [
    { filePath, name: 'ExecutionPlan.markFailed()' },
    { filePath, name: 'ExecutionPlan.getReadyTasks()' }
  ]
  assert.equal(rankOf(matches, target), 2)
})

test('旧查询仍支持路径片段、忽略大小写和空块名', () => {
  const hits = [{ filePath: '/src/Foo.java', name: 'Foo.run()' }]
  assert.equal(rankOf(hits, { path: 'src/FOO', name: null }), 1)
  assert.equal(rankOf(hits, { path: 'Foo', name: 'other' }), null)
  assert.equal(rankOf([], { path: 'Foo' }), null)
})

test('Java 方法题严格区分目录、方法大小写、同名重载和非方法块', () => {
  const target = { path: 'agent/Agent.java', method: 'run(String)' }
  const hit = { filePath: 'D:/src/agent/Agent.java', name: 'Agent.String run(String)', chunkType: 'method' }
  const nearMisses = [
    { ...hit, filePath: 'D:/src/subagent/Agent.java' },
    { ...hit, name: 'Agent.String run(String, List<String>)' },
    { ...hit, name: 'Agent.String Run(String)' },
    { ...hit, name: 'Agent.String rerun(String)' },
    { ...hit, chunkType: 'class' }
  ]
  assert.equal(rankOf([...nearMisses, hit], target), 6)
  assert.equal(rankOf([{ ...hit, filePath: 'agent/Agent.java' }], target), 1)
  assert.equal(rankOf(nearMisses, target), null)
})

test('拒绝路径缺失或内容损坏的候选，避免把坏响应算成未命中', () => {
  const target = { path: 'Plan.java', method: 'run()' }
  const valid = { filePath: 'Plan.java', chunkType: 'method', name: 'Plan.void run()' }
  for (const row of [null, {}, { filePath: ' ' }, { ...valid, name: 42 },
    { ...valid, chunkType: null }, { ...valid, name: null }]) {
    assert.throws(() => rankOf([valid, row], target), /第 2 条/)
  }
  assert.equal(rankOf([{ filePath: 'notes.md', chunkType: 'text', name: null }], target), null)
  assert.equal(rankOf([valid], target), 1)
})
