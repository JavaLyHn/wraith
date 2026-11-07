import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { createCaller } from './rpc.mjs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const jar = process.env.WRAITH_EVAL_TEST_JAR

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'wraith-eval-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  const home = join(root, 'home')
  mkdirSync(home)
  const output = join(root, 'results.json')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.endsWith('_API_KEY') && !name.startsWith('WRAITH_') && !name.startsWith('EMBEDDING_')))
  Object.assign(env, { WRAITH_EVAL_HOME: home, WRAITH_MCP_BUILTIN_BROWSER: 'false',
    WRAITH_EVAL_TIMEOUT: '15', EMBEDDING_PROVIDER: 'ollama', EMBEDDING_BASE_URL: 'http://127.0.0.1:1' })
  return { root, cwd, home, output, env }
}

test('空索引应在发出 embedding 请求前终止，不写分数', { skip: !jar }, t => {
  const { cwd, env, output } = sandbox(t)
  const run = spawnSync(process.execPath, [
    fileURLToPath(new URL('eval.mjs', import.meta.url)), resolve(jar),
    fileURLToPath(new URL('queryset.json', import.meta.url)), '--out', output
  ], { cwd, env, timeout: 30000, encoding: 'utf8' })
  assert.equal(run.status, 1, run.error?.message)
  assert.match(run.stderr, /索引为空/)
  assert.equal(existsSync(output), false)
})

test('从本地建索引到跨进程评测，区分同名重载并输出分组指标', { skip: !jar, timeout: 60000 }, async t => {
  const { root, cwd, home, output, env } = sandbox(t)
  // 只替代外部向量服务。Java 负责分块、写入 SQLite、混合检索和 RPC 序列化。
  const backend = createServer(async (req, res) => {
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    const { prompt } = JSON.parse(body)
    const selected = prompt === '用文字查询记录' || prompt.startsWith('[method:Demo.int find(String)]')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ embedding: selected ? [1, 0] : [0, 1] }))
  })
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => backend.close())
  env.EMBEDDING_BASE_URL = `http://127.0.0.1:${backend.address().port}`
  writeFileSync(join(cwd, 'Demo.java'), [
    'class Demo {', '  int find(int key) { return key; }',
    '  int find(String key) { return key.length(); }', '}'
  ].join('\n'))
  const server = spawn('java', [`-Duser.home=${home}`, '-jar', resolve(jar), 'app-server'],
    { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = once(server, 'close')
  const call = createCaller(server, 15000)
  try {
    await call('session.start')
    const index = await call('rag.index')
    assert.equal(index.chunkCount, 3, JSON.stringify(index))
    assert.equal(index.failedChunks, 0)
    await call('shutdown')
    server.stdin.end()
  } finally {
    server.kill()
    await closed
  }
  const corpus = join(root, 'fixture.jsonl')
  const query = { group: '检索', q: '用文字查询记录', path: 'Demo.java', method: 'find(String)' }
  const other = { ...query, group: '检索扩展', q: '按编号查询记录', method: 'find(int)' }
  writeFileSync(corpus, [query, other].map(q => JSON.stringify(q)).join('\n') + '\n')
  const args = [fileURLToPath(new URL('eval.mjs', import.meta.url)), resolve(jar), corpus,
    '--group', '检索', '--out', output]
  await promisify(execFile)(process.execPath, args, { cwd, env, timeout: 20000 })
  const report = JSON.parse(readFileSync(output, 'utf8'))
  assert.equal(report.rows.length, 1)
  assert.deepEqual(Object.keys(report.groups), ['检索'])
  assert.equal(report.selectedGroup, '检索')
  assert.equal(report.rows[0].rank, 1)
  assert.equal(report.rows[0].method, query.method)
  assert.equal(report.index.chunkCount, 3)
  assert.equal(report.groups[query.group].MRR, 1)
  // 比较结果也要保存，离线复盘无需重新发起检索。
  const next = join(root, 'repeat', 'latest.json')
  await promisify(execFile)(process.execPath, [...args.slice(0, -2), '--baseline', output, '--out', next],
    { cwd, env, timeout: 20000 })
  const saved = JSON.parse(readFileSync(next, 'utf8'))
  assert.equal(saved.comparison.same, 1)
  assert.equal(saved.comparison.unknown, 0)
  assert.deepEqual(saved.comparison.deltas, [])
  assert.equal(saved.comparison.total.before, 1)
  assert.equal(saved.comparison.total.after, 1)
  assert.equal(saved.comparison.total.relative, 0)
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), report)
})
