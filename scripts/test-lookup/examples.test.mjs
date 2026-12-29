import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseCatalog } from './catalog.mjs'
import { search } from './search.mjs'

const rows = parseCatalog(readFileSync(new URL('cases.jsonl', import.meta.url), 'utf8'))

test('用零散的排障线索也能在前三项找到相关测试', () => {
  const examples = [
    ['短期记忆 压缩', 'MemoryManagerTest.java'],
    ['计划 DAG 依赖', 'ExecutionPlanTest.java'],
    ['QQ 长连接 消息序号', 'QqWsClientLogicTest.java'],
    ['SSE 订阅', 'RuntimeApiServerTest.java'],
    ['切换工作区 标签', 'workspaceTabsReset.test.tsx'],
    ['输入框 发送 空文本', 'useChatSubmission.test.tsx'],
    ['Shift 回车 换行', 'composerKeys.test.ts'],
    ['后台任务 删除 排队', 'taskDelete.test.tsx']
  ]
  for (const [query, expected] of examples) {
    const files = search(rows, query, { limit: 3 }).map(row => row.path.split('/').pop())
    assert.ok(files.includes(expected), query + ' → ' + files.join(', '))
  }
})

test('精确的中文问题可以找回对应的用例', () => {
  for (const row of rows) {
    assert.equal(search(rows, row.q, { limit: 1 })[0], row, row.q)
  }
})
