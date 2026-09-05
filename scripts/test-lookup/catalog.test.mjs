import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseCatalog, locate, commandFor } from './catalog.mjs'

const java = { path: 'src/test/java/p/PlanTest.java', test: 'waitsForParent', q: '后继任务会等待前置任务结束吗？' }
const desktop = { path: 'desktop/test/plan.test.tsx', test: '显示等待中', q: '等待确认时按钮是否还在？' }
const load = rows => parseCatalog(rows.map(r => JSON.stringify(r)).join('\r\n'))

test('保留带中文的测试名，接受 BOM 和 Windows 换行', () => {
  const text = '\ufeff' + JSON.stringify(java) + '\r\n\r\n' + JSON.stringify(desktop)
  assert.deepEqual(parseCatalog(text), [java, desktop])
  assert.equal(load([{ ...desktop, path: 'desktop/test/plan.step.test.tsx' }]).length, 1)
  assert.equal(load([{ ...java, test: '等待依赖_重试2次' }])[0].test, '等待依赖_重试2次')
})

test('报告损坏行、重复问题和重复入口，拒绝无效文件及路径穿越', () => {
  assert.throws(() => parseCatalog('\n {'), /第 2 行/)
  assert.throws(() => parseCatalog(''), /空/)
  for (const bad of [null, { ...java, test: 'not a method' }, { ...desktop, test: '' },
    { ...desktop, path: 'desktop/test/../src/plan.test.ts' }, { ...java, path: '/tmp/XTest.java' },
    { ...java, path: 'src/test/java/a/Other;abcTest.java' }, { ...desktop, q: ' ' },
    { ...desktop, q: java.q }, { ...java, q: '不同问题' }]) {
    assert.throws(() => load([java, bad]), /第 2 行/)
  }
})

test('定位测试声明而非其他地方对测试方法的调用或标题的引用', () => {
  assert.equal(locate(java, 'waitsForParent();\n@Test void waitsForParent() {}'), 2)
  assert.equal(locate(desktop, 'const label = "显示等待中"\n it("显示等待中", () => {})'), 2)
  assert.throws(() => locate(java, 'void waitsForParentAgain() {}'), /PlanTest.java/)
  assert.throws(() => locate(desktop, "it('显示等待中',fn)\nit('显示等待中',fn)"), /plan.test.tsx/)
})

test('从项目根目录运行，只生成对应测试的命令，不执行脚本', () => {
  assert.equal(commandFor(java), 'mvn test "-Dtest=p.PlanTest#waitsForParent" -DskipTests=false')
  assert.equal(commandFor(desktop), 'npm --prefix desktop test -- test/plan.test.tsx')
})

test('目录内的每个问题都指向仓库内唯一可定位的用例', () => {
  const base = new URL('../../', import.meta.url)
  const rows = parseCatalog(readFileSync(new URL('./cases.jsonl', import.meta.url), 'utf8'))
  for (const row of rows) {
    const src = readFileSync(new URL(row.path, base), 'utf8')
    assert.ok(locate(row, src) > 0, row.path)
  }
})
