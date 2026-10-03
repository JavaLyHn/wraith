import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const file = name => fileURLToPath(new URL(name, import.meta.url))
const entry = JSON.parse(readFileSync(file('impact.jsonl'), 'utf8').trim().split(/\r?\n/)[0])

function run(...args) {
  return withInput('', ...args)
}

function withInput(input, ...args) {
  return spawnSync(process.execPath, [file('affected.mjs'), ...args], {
    cwd: file('../'), env: { ...process.env, PATH: '' }, encoding: 'utf8', timeout: 10000, input
  })
}

test('多路径查询同时列出已匹配和未收录的文件，无需启动构建工具', () => {
  const result = run('--json', entry.source, entry.source.replaceAll('/', '\\'), 'docs/notes.md')
  assert.equal(result.status, 0, result.stderr)
  const { suites, unmapped } = JSON.parse(result.stdout)
  assert.deepEqual(unmapped, ['docs/notes.md'])
  assert.deepEqual(suites.map(s => s.path), entry.tests)
  for (const suite of suites) {
    assert.deepEqual(suite.reasons, [{ source: entry.source, focus: entry.focus }])
    assert.match(suite.command, /^(mvn|npm) /)
  }
  const plain = run(entry.source)
  assert.ok(plain.stdout.includes(entry.focus))
  assert.ok(plain.stdout.includes(suites[0].command))
})

test('接收 Git 变更清单，兼容 CRLF、路径空格和 NUL 分隔的文件名', () => {
  for (const sep of ['\n', '\r\n', '\0']) {
    const other = sep === '\0' ? 'note\nname.md' : 'note name.md'
    const input = [entry.source, other, entry.source, ''].join(sep)
    const result = withInput(input, '--stdin', '--json')
    assert.equal(result.status, 0, result.stderr)
    const { suites, unmapped } = JSON.parse(result.stdout)
    assert.deepEqual(suites.map(s => s.path), entry.tests)
    assert.deepEqual(unmapped, [other])
  }
  assert.deepEqual(JSON.parse(run('--stdin', '--json').stdout), { suites: [], unmapped: [] })
  assert.match(run('--stdin').stdout, /未收到/)
  assert.equal(run('--stdin', entry.source).status, 64)
  assert.equal(run('--stdin', '--stdin').status, 64)
})

test('对未收录文件明确提示，不会误报无需测试', () => {
  const result = run('notes/sample.txt')
  assert.equal(result.status, 0)
  assert.match(result.stdout, /未收录.*notes\/sample.txt/)
  assert.match(result.stdout, /仍需/)
  assert.deepEqual(JSON.parse(run('--json', 'notes/sample.txt').stdout),
    { suites: [], unmapped: ['notes/sample.txt'] })
})

test('UTF-8 文本清单的 BOM 和 NUL 管道末尾的额外换行不属于路径', () => {
  for (const input of ['\ufeff' + entry.source + '\r\n', entry.source + '\0\r\n']) {
    const result = withInput(input, '--stdin', '--json')
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout).unmapped, [])
    assert.deepEqual(JSON.parse(result.stdout).suites.map(s => s.path), entry.tests)
  }
  const raw = withInput('\ufeffnotes.md\0\n\0', '--stdin', '--json')
  assert.deepEqual(JSON.parse(raw.stdout).unmapped, ['\ufeffnotes.md', '\n'])
})

test('自检核实映射中的源文件和测试，帮助与错误参数有独立退出码', () => {
  const check = run('--check')
  assert.equal(check.status, 0, check.stderr)
  assert.match(check.stdout, /\d+ 个源文件/)
  assert.match(run('--help').stdout, /--json/)
  for (const args of [[], ['--json'], ['--other'], ['--check', entry.source],
    ['--json', '--json', entry.source], ['--check', '--json'], ['  ']]) {
    assert.equal(run(...args).status, 64, args.join(' '))
  }
})

test('已收录的测试文件自身有改动时也会被推荐，与源码建议合并', () => {
  const direct = entry.tests[0]
  const standalone = run('--json', direct)
  assert.equal(standalone.status, 0, standalone.stderr)
  const result = JSON.parse(standalone.stdout)
  assert.deepEqual(result.unmapped, [])
  assert.deepEqual(result.suites.map(s => s.path), [direct])
  const mixed = JSON.parse(run('--json', entry.source, direct, direct).stdout)
  assert.deepEqual(mixed.suites.map(s => s.path), entry.tests)
  assert.deepEqual(mixed.suites[0].reasons.map(r => r.source), [entry.source, direct])
  const unknown = 'desktop/test/NotInCatalog.test.ts'
  assert.deepEqual(JSON.parse(run('--json', unknown).stdout), { suites: [], unmapped: [unknown] })
})

test('严格模式保留全部结果，让自动化脚本通过退出码识别未收录文件', () => {
  const partial = run('--strict', '--json', entry.source, 'new.ts')
  assert.equal(partial.status, 2, partial.stderr)
  const result = JSON.parse(partial.stdout)
  assert.deepEqual(result.unmapped, ['new.ts'])
  assert.deepEqual(result.suites.map(s => s.path), entry.tests)
  assert.equal(run('--strict', entry.source).status, 0)
  assert.equal(withInput('new.ts\n', '--stdin', '--strict').status, 2)
  assert.equal(run('--check', '--strict').status, 64)
})
