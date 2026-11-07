import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Windows 的 system32/bash.exe 可能是 WSL 启动器，优先选用 Git for Windows 的 Bash。
const bash = process.platform === 'win32'
  ? process.env.PATH.split(delimiter).map(dir => join(dir, '..', 'bin', 'bash.exe')).find(existsSync)
  : 'bash'
const skip = !bash || spawnSync(bash, ['--version']).status !== 0 ? 'Bash 不可用' : false

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'wraith eval-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  cpSync(fileURLToPath(new URL('.', import.meta.url)), join(root, 'scripts', 'rag-eval'), { recursive: true })
  function run(...flags) {
    return spawnSync(bash, ['scripts/rag-eval/run-eval.sh', ...flags], {
      cwd: root, encoding: 'utf8', timeout: 15000
    })
  }
  return { root, run }
}

test('离线列出默认题和扩展题分组，无需 JAR，也不创建 target', { skip }, t => {
  const { root, run } = sandbox(t)
  for (const args of [[], ['--extended']]) {
    const result = run(...args, '--list-groups')
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const groups = JSON.parse(result.stdout)
    const file = args.length ? 'extended.jsonl' : 'queryset.json'
    const raw = readFileSync(new URL(file, import.meta.url), 'utf8')
    const count = args.length ? raw.split(/\r?\n/).filter(s => s.trim()).length : JSON.parse(raw).queries.length
    assert.equal(Object.values(groups).reduce((sum, n) => sum + n, 0), count)
  }
  assert.ok(!existsSync(join(root, 'target')))
})

test('检查 JAR 前拒绝未知或冲突的参数，不产生输出目录', { skip }, t => {
  const { root, run } = sandbox(t)
  for (const args of [['--list-group'], ['--extended', '--list-groups', '--save-baseline'],
    ['--vs-baseline', '--save-baseline'], ['--extended', '--extended']]) {
    const result = run(...args)
    assert.equal(result.status, 64, result.stderr)
    assert.doesNotMatch(result.stderr, /缺 jar/)
  }
  assert.ok(!existsSync(join(root, 'target')))
})
