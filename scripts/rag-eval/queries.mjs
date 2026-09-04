/** 保留老版 JSON 查询。JSONL 的每一行必须能定位到具体方法。 */
export function parseQueries(raw, file) {
  const lines = file.toLowerCase().endsWith('.jsonl')
  const text = raw.replace(/^\uFEFF/, '')
  const queries = []
  const seen = new Set()
  function add(item, where) {
    for (const key of lines ? ['q', 'path', 'group', 'method'] : ['q', 'path']) {
      if (typeof item?.[key] !== 'string' || !item[key].trim()) {
        throw new Error(`${where} 缺少有效的 ${key}`)
      }
    }
    const question = item.q.trim()
    if (seen.has(question)) throw new Error(`${where} 问题重复 ${question}`)
    seen.add(question)
    queries.push(item)
  }
  if (lines) {
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (!line.trim()) continue
      const where = `第 ${index + 1} 行`
      let item
      try { item = JSON.parse(line) } catch (e) { throw new Error(`${where} JSON 解析失败 ${e.message}`) }
      add(item, where)
    }
  } else {
    const list = JSON.parse(text)?.queries
    if (!Array.isArray(list)) throw new Error('缺少 queries 数组')
    list.forEach((q, i) => add(q, `第 ${i + 1} 题`))
  }
  if (!queries.length) throw new Error('查询集为空')
  return queries
}
