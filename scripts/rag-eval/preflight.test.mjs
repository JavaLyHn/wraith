import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('./eval.mjs', import.meta.url))
function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'wraith-check-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, 'questions.json'), JSON.stringify({ queries: [{ q: '查找文件', path: 'a.java' }] }))
  // 禁用 Java。若启动 JVM，命令会以运行错误退出，而非给出明确的参数错误。
  const run = (args, env = {}) => spawnSync(process.execPath,
    [cli, 'test.jar', 'questions.json', ...args],
    { cwd, env: { ...process.env, PATH: '', ...env }, timeout: 4000, encoding: 'utf8' })
  return { cwd, run }
}

test('缺失或无法解析的基线在启动 Java 前报错，并指明文件', t => {
  const { cwd, run } = setup(t)
  for (const raw of [null, '{', '{}', '{"rows":[]}', '{"rows":[null]}']) {
    if (raw !== null) writeFileSync(join(cwd, 'old.json'), raw)
    const result = run(['--baseline', 'old.json'])
    assert.equal(result.status, 64, result.stderr)
    assert.match(result.stderr, /基线.*old\.json/)
  }
})

test('报告路径不得覆盖题库、基线、JAR 或指向同一文件的硬链接', t => {
  const { cwd, run } = setup(t)
  writeFileSync(join(cwd, 'old.json'), '{"rows":[{"q":"问题","rank":1}],"topK":10}')
  linkSync(join(cwd, 'old.json'), join(cwd, 'alias.json'))
  for (const out of ['questions.json', './old.json', 'test.jar', 'alias.json', ' ', '.']) {
    const result = run(['--baseline', 'old.json', '--out', out])
    assert.equal(result.status, 64, out + ' ' + result.stderr)
    assert.match(result.stderr, /--out/)
  }
})

test('过小、负数或溢出定时器范围的超时配置必须明确报错', t => {
  const { run } = setup(t)
  for (const value of ['-5', '0', '0.0001', 'Infinity', '3s', '2147484']) {
    const result = run([], { WRAITH_EVAL_TIMEOUT: value })
    assert.equal(result.status, 64, result.stderr)
    assert.match(result.stderr, /WRAITH_EVAL_TIMEOUT/)
  }
  assert.equal(run(['--list-groups'], { WRAITH_EVAL_TIMEOUT: '3s' }).status, 0)
})
