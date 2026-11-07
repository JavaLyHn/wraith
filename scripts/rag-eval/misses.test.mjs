import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('misses.mjs', import.meta.url))
const hit = { q: '哪步先执行？', group: '计划', path: 'Task.java', rank: 10 }
const late = { q: '如何规划？', group: '计划执行', path: 'Plan.java', method: 'run()', rank: 11, returned: 12 }
const absent = { q: '如何检索？', group: '检索', path: 'Search.java', name: 'search', rank: null, returned: 0 }
const report = { topK: 12, rows: [hit, late, absent] }

function run(data, ...args) {
  const input = typeof data === 'string' ? data : JSON.stringify(data)
  return spawnSync(process.execPath, [cli, '-', ...args], {
    input, encoding: 'utf8', timeout: 4000, env: { ...process.env, PATH: '' }
  })
}

function output(...args) {
  const p = run(...args)
  assert.equal(p.status, 0, p.stderr)
  return JSON.parse(p.stdout)
}

test('仅列出前十未命中的问题，保留原名次、答案字段和顺序', () => {
  assert.deepEqual(output('\uFEFF' + JSON.stringify(report)), [late, absent])
  const old = { q: '工具在哪里？', group: '', rank: null }
  assert.deepEqual(output({ topK: 10, rows: [old] }, '--group', '未分组'), [{ ...old, group: '未分组' }])
})

test('完整组名精确匹配，区分命中所有题和根本没有这个组', () => {
  assert.deepEqual(output(report, '--group', '计划'), [])
  assert.deepEqual(output(report, '--group', '计划执行'), [late])
  for (const args of [['--group', '计'], ['--group'], ['--group', '检索', '--group', '计划']]) {
    const p = run(report, ...args)
    assert.equal(p.status, 64, p.stderr)
    assert.match(p.stderr, /--group/)
    assert.equal(p.stdout, '')
  }
})

test('拒绝损坏报告，分组筛选前也要核对所有题目的名次与实际返回数', () => {
  const bad = [null, { ...late, q: '' }, { ...late, rank: undefined }, { ...late, rank: 0 },
    { ...late, rank: 13 }, { ...late, returned: 8 }, { ...late, rank: '11' }]
  for (const input of ['{', {}, { topK: 9, rows: [hit] }, { topK: 12, rows: [] },
    ...bad.map(row => ({ topK: 12, rows: [absent, row] }))]) {
    const p = run(input, '--group', '检索')
    assert.equal(p.status, 64, p.stderr)
    assert.match(p.stderr, /报告/)
    assert.equal(p.stdout, '')
  }
})
