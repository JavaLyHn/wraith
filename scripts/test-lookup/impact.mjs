import { commandFor, isTestPath } from './catalog.mjs'

const java = /^src\/main\/java\/(?:[A-Za-z_]\w*\/)*[A-Za-z_]\w*\.java$/
const desktop = /^desktop\/src\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.tsx?$/
const text = value => typeof value === 'string' && value.trim() && !/[\x00-\x1f]/.test(value)

export function parseImpact(raw, knownTests) {
  const index = new Map()
  for (const [i, line] of raw.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    const where = '回归映射第 ' + (i + 1) + ' 行'
    let entry
    try { entry = JSON.parse(line) } catch { throw new Error(where + ' JSON 无效') }
    const { source, focus, tests } = entry ?? {}
    if (!text(source) || !(java.test(source) || desktop.test(source))) {
      throw new Error(where + ' 源文件路径无效')
    }
    if (index.has(source)) throw new Error(where + ' 源文件重复 ' + source)
    if (!text(focus)) throw new Error(where + ' 缺少检查要点')
    if (!Array.isArray(tests) || !tests.length || new Set(tests).size !== tests.length) {
      throw new Error(where + ' 测试列表为空或重复')
    }
    for (const path of tests) {
      if (!isTestPath(path) || !knownTests.has(path) || java.test(source) !== path.endsWith('.java')) {
        throw new Error(where + ' 测试无效、未收录或平台不符 ' + path)
      }
    }
    index.set(source, { source, focus, tests })
  }
  if (!index.size) throw new Error('回归映射为空')
  return index
}

// 只用输入查表。推荐整份测试文件，由调用方决定要不要执行。
export function recommend(index, paths) {
  const suites = new Map()
  const unmapped = []
  const sources = new Set(paths.map(path => path.replaceAll('\\', '/').replace(/^(\.\/)+/, '')))
  for (const source of sources) {
    const entry = index.get(source)
    if (!entry) {
      unmapped.push(source)
      continue
    }
    for (const path of entry.tests) {
      if (!suites.has(path)) suites.set(path, { path, command: commandFor({ path }), reasons: [] })
      suites.get(path).reasons.push({ source, focus: entry.focus })
    }
  }
  return { suites: [...suites.values()], unmapped }
}
