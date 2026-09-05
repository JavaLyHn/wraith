const clean = text => text.normalize('NFKC').replaceAll('\\', '/').toLowerCase()
const filler = new Set(['如何', '怎么', '为何', '什么', '是否', '能否', '问题', '解决', '怎样', '为什么'])

// 中文用相邻双字，英文保留标识符，同时识别拆开的驼峰单词。
function terms(text) {
  const words = text.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z\d])([A-Z])/g, '$1 $2')
  const result = new Set(clean(text).match(/[a-z0-9]+/g))
  for (const token of clean(words).match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []) {
    if (/^[a-z0-9]/.test(token) || token.length === 1) result.add(token)
    else for (let i = 1; i < token.length; i++) {
      const pair = token.slice(i - 1, i + 1)
      if (!filler.has(pair)) result.add(pair)
    }
  }
  return result
}

export function search(rows, query, { platform, limit = 5 } = {}) {
  const needle = clean(query.trim())
  const wanted = terms(query)
  if (!wanted.size) return []
  const matches = []
  for (const row of rows) {
    const desktop = row.path.startsWith('desktop/')
    if (platform && platform !== (desktop ? 'desktop' : 'java')) continue
    const file = row.path.split('/').pop()
    const keywords = terms([file, row.q, row.test].join(' '))
    let score = 0
    for (const word of wanted) if (keywords.has(word)) score++
    // 精确问题和文件路径优先。相同分数保留目录顺序。
    if ([row.path, row.test, row.q].some(value => clean(value) === needle)) score += 2 * wanted.size
    else if (clean(file).replace(/(?:\.test\.tsx?|test\.java)$/, '') === needle) score += wanted.size
    else if (score && [row.path, row.test, row.q].some(value => clean(value).includes(needle))) score += wanted.size
    if (score) matches.push({ row, score })
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, limit).map(hit => hit.row)
}
