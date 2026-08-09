import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createCaller } from './rpc.mjs'

const file = name => fileURLToPath(new URL(name, import.meta.url))

test('Top-K 不足十条或不是正整数时应在启动 Java 之前拒绝', () => {
  for (const value of ['5', 'NaN', '11.5']) {
    const proc = spawnSync(process.execPath, [file('eval.mjs'), file('missing.jar'), file('queryset.json'), '--topk', value],
      { encoding: 'utf8', timeout: 5000 })
    assert.equal(proc.status, 64, proc.stderr)
    assert.match(proc.stderr, /topk.*10/)
  }
})

test('JVM 启动失败时立即报告进程错误，不把它误判成 RPC 超时', () => {
  const proc = spawnSync(process.execPath, [file('eval.mjs'), file('missing.jar'), file('queryset.json')], {
    encoding: 'utf8', timeout: 5000, env: { ...process.env, WRAITH_EVAL_TIMEOUT: '2' }
  })
  assert.equal(proc.status, 1, proc.error?.message)
  assert.match(proc.stderr, /app-server|spawn java/)
  assert.doesNotMatch(proc.stderr, /超时/)
})

test('只接收当前 id 的结果，处理多次调用、RPC 错误及超时', async t => {
  const child = spawn(process.execPath, ['-e', `
    const rl = require('node:readline').createInterface({ input: process.stdin })
    rl.on('line', line => {
      const { id, method, params } = JSON.parse(line)
      console.log('ready')
      console.log(JSON.stringify({ method: 'notify' }))
      console.log(JSON.stringify({ id: id - 1, result: 'stale' }))
      if (method === 'wait') return
      if (method === 'empty') return console.log(JSON.stringify({ id }))
      if (method === 'nullError') return console.log(JSON.stringify({ id, error: null }))
      if (method === 'bad') console.log(JSON.stringify({ id, error: { message: 'no session' } }))
      else console.log(JSON.stringify({ id, result: params }))
    })
  `])
  t.after(() => child.kill())
  const call = createCaller(child, 1000)
  assert.deepEqual(await call('first', { q: '中文' }), { q: '中文' })
  await assert.rejects(call('empty'), /empty.*result.*error/)
  await assert.rejects(call('nullError'), /nullError.*result.*error/)
  assert.equal(await call('nullable', null), null)
  await assert.rejects(call('bad'), /bad.*no session/)
  const slow = call('wait')
  await assert.rejects(call('second'), /尚在等待 wait/)
  await assert.rejects(slow, /wait 超时/)
  assert.deepEqual(await call('last'), {})
})

test('进程仍在运行但 stdout 管道已关闭时立即报告请求名，后续调用也不再等待', async t => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'])
  t.after(() => child.kill())
  const call = createCaller(child, 500)
  const result = call('rag.status')
  child.stdout.destroy()
  await assert.rejects(result, /rag\.status.*app-server.*stdout/)
  assert.equal(child.exitCode, null)
  await assert.rejects(call('rag.search'), /app-server.*stdout/)
})

test('进程退出伴随 stdout 关闭时保留退出码和正在等待的请求名', async t => {
  const child = spawn(process.execPath, ['-e', "process.stdin.once('data', () => process.exit(23))"])
  t.after(() => child.kill())
  const call = createCaller(child, 1000)
  await assert.rejects(call('session.start'), /session\.start.*app-server.*23/)
})
