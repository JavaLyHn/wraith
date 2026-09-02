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
