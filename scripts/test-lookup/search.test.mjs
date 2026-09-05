import test from 'node:test'
import assert from 'node:assert/strict'
import { search } from './search.mjs'

const memory = { path: 'src/test/java/p/MemoryManagerTest.java', test: 'compressBeforeEviction', q: '短期记忆满了会先压缩再淘汰吗？' }
const input = { path: 'desktop/test/useChatSubmission.test.tsx', test: '已提交的内容', q: '消息输入框的文字发送后为空怎么办？' }
const history = { path: 'src/test/java/p/HistoryTest.java', test: 'load', q: '已归档的消息可以恢复吗？' }
const rows = [history, input, memory]

test('多段中文线索优先匹配同一个用例，匹配不到时不凑数', () => {
  assert.equal(search(rows, '记忆 压缩')[0], memory)
  assert.equal(search(rows, '为什么消息输入框是空的')[0], input)
  assert.deepEqual(search(rows, '火星轨道'), [])
  assert.deepEqual(search(rows, '  ？ '), [])
})

test('接受类名、驼峰拆词、方法名和 Windows 风格路径', () => {
  assert.equal(search(rows, 'memory manager')[0], memory)
  assert.equal(search(rows, 'compressBeforeEviction')[0], memory)
  assert.equal(search(rows, 'USECHATSUBMISSION')[0], input)
  assert.equal(search(rows, 'desktop\\test\\useChatSubmission.test.tsx')[0], input)
})

test('问句里的通用词和英文单词中间的字母不构成命中', () => {
  const sse = { path: 'src/test/java/p/StreamTest.java', test: 'openSseStream', q: '如何打开事件订阅？' }
  const asset = { path: 'desktop/test/asset.test.ts', test: 'loadAsset', q: '载入资源是否存在问题？' }
  assert.deepEqual(search([sse, asset], '如何解决火星轨道问题'), [])
  assert.deepEqual(search([sse, asset], 'SSE'), [sse])
  assert.deepEqual(search(rows, 'memorymanager'), [memory])
})

test('限定平台与返回条数，结果稳定且不改变输入', () => {
  assert.deepEqual(search(rows, '消息', { platform: 'java' }), [history])
  assert.deepEqual(search(rows, '消息', { platform: 'desktop' }), [input])
  assert.deepEqual(search(rows, '消息', { limit: 1 }), [history])
  assert.deepEqual(rows, [history, input, memory])
})
