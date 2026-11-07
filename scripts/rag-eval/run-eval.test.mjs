import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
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

test('不允许丢失、拼错或重复的组名，也不允许选组时列出全部组', { skip }, t => {
  const { root, run } = sandbox(t)
  for (const args of [[], ['  '], ['--save-baseline'], ['不存在的分组'],
    ['记忆管理', '--list-groups'], ['记忆管理', '--group', '提示词']]) {
    const result = run('--extended', '--group', ...args)
    assert.equal(result.status, 64, result.stderr)
    assert.doesNotMatch(result.stderr, /缺 jar/)
  }
  assert.ok(!existsSync(join(root, 'target')))
})

test('默认和扩展题集按组隔离基线，空格和路径片段不能改变输出目录', { skip }, t => {
  const { root, run } = sandbox(t)
  const dir = join(root, 'scripts', 'rag-eval')
  const target = join(root, 'target')
  mkdirSync(target)
  writeFileSync(join(target, 'wraith-1.0-SNAPSHOT.jar'), '')
  const name = '../会话 模块'
  const rows = [name, '会话'].map(group => ({ group, q: group, path: 'A.java', method: 'f()' }))
  writeFileSync(join(dir, 'queryset.json'), JSON.stringify({ queries: rows }))
  writeFileSync(join(dir, 'extended.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'))
  // 在评测进程边界记录包装器传入的选项，避免启动 Java 和向量服务。
  writeFileSync(join(dir, 'eval.mjs'), `
    import { writeFileSync } from 'node:fs'
    import { parseArgs } from 'node:util'
    const options = { group: { type: 'string' }, out: { type: 'string' }, baseline: { type: 'string' } }
    const { values } = parseArgs({ args: process.argv.slice(4), options })
    writeFileSync(values.out, JSON.stringify(values))
  `)
  const hash = createHash('sha256').update(name).digest('hex')
  for (const args of [[], ['--extended']]) {
    const out = join(target, 'rag-eval', args.length ? 'extended' : '')
    const groupDir = join(out, 'groups', hash)
    const base = join(groupDir, 'baseline.json')
    const save = run(...args, '--group', name, '--save-baseline')
    assert.equal(save.status, 0, save.stderr)
    assert.equal(JSON.parse(readFileSync(base, 'utf8')).group, name)
    assert.equal(run(...args, '--group', '会话', '--vs-baseline').status, 1)
    assert.equal(run(...args, '--group', '  ' + name + '  ', '--vs-baseline').status, 0)
    const latest = JSON.parse(readFileSync(join(groupDir, 'latest.json'), 'utf8'))
    assert.equal(join(latest.baseline), base)
    assert.equal(run(...args, '--group', name).status, 0)
    const plain = JSON.parse(readFileSync(join(groupDir, 'latest.json'), 'utf8'))
    assert.equal(plain.group, name)
    assert.equal(plain.baseline, undefined)
    assert.ok(!existsSync(join(out, 'baseline.json')))
    assert.equal(run(...args, '--save-baseline').status, 0)
    assert.ok(existsSync(join(out, 'baseline.json')))
  }
})
