import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const jar = process.env.WRAITH_EVAL_TEST_JAR

test('空索引应在发出 embedding 请求前终止，不写分数', { skip: !jar }, t => {
  const root = mkdtempSync(join(tmpdir(), 'wraith-eval-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  const home = join(root, 'home')
  mkdirSync(home)
  const output = join(root, 'results.json')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.endsWith('_API_KEY') && !name.startsWith('WRAITH_') && !name.startsWith('EMBEDDING_')))
  const run = spawnSync(process.execPath, [
    fileURLToPath(new URL('eval.mjs', import.meta.url)), resolve(jar),
    fileURLToPath(new URL('queryset.json', import.meta.url)), '--out', output
  ], {
    cwd, timeout: 30000, encoding: 'utf8',
    env: { ...env, WRAITH_EVAL_HOME: home, WRAITH_MCP_BUILTIN_BROWSER: 'false',
      WRAITH_EVAL_TIMEOUT: '15', EMBEDDING_BASE_URL: 'http://127.0.0.1:1' }
  })
  assert.equal(run.status, 1, run.error?.message)
  assert.match(run.stderr, /索引为空/)
  assert.equal(existsSync(output), false)
})
