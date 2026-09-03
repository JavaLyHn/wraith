import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rankOf } from './score.mjs'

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
