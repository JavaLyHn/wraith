import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseImpact, recommend } from './impact.mjs'

const a = 'src/main/java/p/Plan.java'
const b = 'src/main/java/p/Task.java'
const ui = 'desktop/src/renderer/Panel.tsx'
const suite = 'src/test/java/p/PlanTest.java'
const other = 'src/test/java/p/TaskTest.java'
const panel = 'desktop/test/Panel.windows.test.tsx'
const known = new Set([suite, other, panel])
const one = { source: a, focus: '检查步骤依赖', tests: [suite] }
const two = { source: b, focus: '查看失败状态', tests: [other, suite] }
const three = { source: ui, focus: '确认面板更新', tests: [panel] }
const load = (...entries) => parseImpact('\ufeff' + entries.map(v => JSON.stringify(v)).join('\r\n'), known)

test('目录保留每个源文件的检查要点和测试顺序', () => {
  assert.deepEqual([...load(one, two, three).values()], [one, two, three])
})

test('拒绝损坏、越界、重复、未知或跨平台的目录项并报告行号', () => {
  assert.throws(() => parseImpact('', known), /空/)
  assert.throws(() => parseImpact('\n{', known), /第 2 行/)
  for (const bad of [null, one, { ...two, focus: ' ' }, { ...two, tests: [] },
    { ...two, tests: [suite, suite] }, { ...two, tests: [panel] },
    { ...two, tests: ['src/test/java/p/MissingTest.java'] },
    { ...two, source: 'src/main/java/../p/Task.java' }, { ...two, source: '/tmp/Task.java' },
    { ...two, source: 'src/main/java/p/Task.java\n' }, { ...two, source: 'src/main/java/p/X.ts' }]) {
    assert.throws(() => load(one, bad), /第 2 行/)
  }
})

test('多文件改动按输入顺序去重，同时保留每条推荐的来源和检查要点', () => {
  const index = load(one, two, three)
  const result = recommend(index, [a.replaceAll('/', '\\'), './' + b, ui, a, 'docs/dev.md', 'docs/dev.md'])
  assert.deepEqual(result.unmapped, ['docs/dev.md'])
  assert.deepEqual(result.suites.map(s => s.path), [suite, other, panel])
  assert.deepEqual(result.suites[0].reasons, [{ source: a, focus: one.focus }, { source: b, focus: two.focus }])
  assert.equal(result.suites[0].command, 'mvn test "-Dtest=p.PlanTest" -DskipTests=false')
  assert.equal(result.suites[2].command, 'npm --prefix desktop test -- test/Panel.windows.test.tsx')
})

test('只按完整路径精确匹配，同名文件和陌生路径均不自动扩展', () => {
  const inputs = ['Plan.java', 'src/main/java/q/Plan.java', '../' + a, '/repo/' + a, 'unknown path']
  assert.deepEqual(recommend(load(one), inputs), { suites: [], unmapped: inputs })
})

test('目录中即使传入额外已知路径，也不能生成任意命令', () => {
  const unsafe = 'desktop/test/Bad;echo.test.ts'
  const item = { ...three, tests: [unsafe] }
  assert.throws(() => parseImpact(JSON.stringify(item), new Set([unsafe])), /第 1 行/)
})
