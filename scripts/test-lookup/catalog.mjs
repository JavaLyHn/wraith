const javaPath = /^src\/test\/java\/(?:[A-Za-z_]\w*\/)*[A-Za-z_]\w*Test\.java$/
const desktopPath = /^desktop\/test\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.test\.tsx?$/
const validText = value => typeof value === 'string' && value.trim() && !/[\x00-\x1f]/.test(value)

export function isTestPath(path) {
  return validText(path) && (javaPath.test(path) || desktopPath.test(path))
}

export function parseCatalog(raw) {
  const rows = []
  const questions = new Set()
  const targets = new Set()
  for (const [i, line] of raw.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    const where = '第 ' + (i + 1) + ' 行'
    let row
    try { row = JSON.parse(line) } catch { throw new Error(where + ' JSON 无效') }
    if (![row?.q, row?.path, row?.test].every(validText)) throw new Error(where + ' 需要 q、path 和 test')
    const { q, path, test } = row
    if (!isTestPath(path) || (javaPath.test(path) && !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(test))) {
      throw new Error(where + ' 测试路径或方法名无效')
    }
    const key = path + '#' + test
    if (questions.has(q.trim()) || targets.has(key)) throw new Error(where + ' 问题或用例重复')
    targets.add(key)
    questions.add(q.trim())
    rows.push(row)
  }
  if (!rows.length) throw new Error('测试目录为空')
  return rows
}

// 声明行按需查找，避免在目录中保存容易过期的行号。
export function locate({ path, test }, source) {
  const java = path.endsWith('.java')
  const method = java && new RegExp('\\bvoid\\s+' + test + '\\s*\\(')
  const matches = []
  for (const [i, line] of source.split(/\r?\n/).entries()) {
    if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) continue
    if (java) {
      if (method.test(line)) matches.push(i + 1)
    } else {
      const declaration = line.match(/\b(?:it|test)(?:\.\w+)?\s*\(\s*(['"`])(.*?)\1/)
      if (declaration?.[2] === test) matches.push(i + 1)
    }
  }
  if (matches.length !== 1) throw new Error(path + ' 中找到 ' + matches.length + ' 个声明 ‒ ' + test)
  return matches[0]
}

export function commandFor({ path, test }) {
  if (path.endsWith('.java')) {
    const name = path.slice('src/test/java/'.length, -5).replaceAll('/', '.')
    return 'mvn test "-Dtest=' + name + (test ? '#' + test : '') + '" -DskipTests=false'
  }
  // Vitest 的 -t 接受正则。直接运行文件，避免标题中的特殊字符改变过滤含义。
  return 'npm --prefix desktop test -- ' + path.slice('desktop/'.length)
}
