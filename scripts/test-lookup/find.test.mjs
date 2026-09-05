import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const file = name => fileURLToPath(new URL(name, import.meta.url))
const rows = readFileSync(file('cases.jsonl'), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
function run(...args) {
  return spawnSync(process.execPath, [file('find.mjs'), ...args], {
    cwd: file('../'), encoding: 'utf8', timeout: 10000, env: { ...process.env, PATH: '' }
  })
}

test('在项目子目录也能查找问题并获得准确的源码行号和命令', () => {
  for (const row of [rows[0], rows.at(-1)]) {
    const result = run(row.q, '--limit', '1', '--json')
    assert.equal(result.status, 0, result.stderr)
    const hits = JSON.parse(result.stdout)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].path, row.path)
    const code = readFileSync(file('../../' + row.path), 'utf8')
    assert.ok(code.split(/\r?\n/)[hits[0].line - 1].includes(row.test))
    assert.match(hits[0].command, /^(npm|mvn) /)
  }
})

test('空结果和参数错误可区分，帮助与校验可独立运行', () => {
  const empty = run('--json', 'XYZ8675309abc')
  assert.equal(empty.status, 0, empty.stderr)
  assert.deepEqual(JSON.parse(empty.stdout), [])
  assert.match(run('--help').stdout, /--platform/)
  assert.match(run('--check').stdout, new RegExp(String(rows.length)))
  for (const args of [[], ['--platform', 'xyz', '任务'], ['--limit', '0', '工具'],
    ['--check', '问题'], ['--oops'], ['--limit', 'abc', '计划'], ['   ']]) {
    assert.equal(run(...args).status, 64, String(args))
  }
})
