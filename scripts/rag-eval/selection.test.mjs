import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { parseQueries } from './queries.mjs'

const file = name => fileURLToPath(new URL(name, import.meta.url))
const corpus = file('extended.jsonl')
const questions = parseQueries(readFileSync(corpus, 'utf8'), corpus)
function run(...flags) {
  // 无效的 JAR 可以检出意外的模型进程启动。
  return spawnSync(process.execPath, [file('eval.mjs'), file('missing.jar'), corpus, ...flags],
    { encoding: 'utf8', timeout: 5000 })
}

test('离线查看分组时不启动 JVM，按完整组名精确列出每组题量', () => {
  const result = run('--list-groups')
  assert.equal(result.status, 0, result.stderr)
  const counts = JSON.parse(result.stdout)
  assert.equal(counts['终端交互'], questions.filter(q => q.group === '终端交互').length)
  assert.equal(counts['终端渲染'], questions.filter(q => q.group === '终端渲染').length)
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), questions.length)
})

test('组名错误和漏传参数必须在运行评测之前报错', () => {
  for (const flags of [['--group', '终端'], ['--group'], ['--group', '--out', 'result.json']]) {
    const result = run(...flags)
    assert.equal(result.status, 64, result.stderr)
    assert.match(result.stderr, /--group/)
  }
})

test('拒绝拼错的标志、重复选组和含义冲突的参数，避免意外运行全部题目', () => {
  for (const flags of [
    ['--gruop', '终端渲染'], ['--group', '记忆管理', '--group', '提示词'],
    ['--list-groups', '--group', '任务编排'], ['--out'], ['--baseline', '--topk', '10']
  ]) {
    const result = run(...flags)
    assert.equal(result.status, 64, JSON.stringify(flags) + result.stderr)
    assert.match(result.stderr, /--/)
  }
})
