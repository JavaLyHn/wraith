import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rankOf, summarize } from './score.mjs'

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
