const normalizePath = value => String(value ?? '').replaceAll('\\', '/').toLowerCase()

export const rr10 = rank => rank > 0 && rank <= 10 ? 1 / rank : 0

export function summarize(rows) {
  const n = rows.length
  if (!n) throw new Error('评测结果为空')
  const hits = k => rows.filter(x => x.rank != null && x.rank <= k).length
  const rate = k => 100 * hits(k) / n
  return {
    n, R1: rate(1), R3: rate(3), R5: rate(5), R10: rate(10),
    MRR: rows.reduce((sum, x) => sum + rr10(x.rank), 0) / n,
    misses: n - hits(10)
  }
}

/** 分组只用于定位退化。全局分数仍对每个问题等权计分。 */
export function summarizeGroups(rows) {
  const groups = new Map()
  for (const row of rows) {
    const key = row.group || '未分组'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return Object.fromEntries([...groups].map(([key, items]) => [key, summarize(items)]))
}

/** 正确答案在结果列表里的位置(1-based)；不在则 null。 */
export function rankOf(results, tgt) {
  for (const [i, hit] of results.entries()) {
    if (typeof hit?.filePath !== 'string' || !hit.filePath.trim() ||
        (hit.name != null && typeof hit.name !== 'string') ||
        (tgt.method && (typeof hit.chunkType !== 'string' || !hit.chunkType.trim())) ||
        (hit.chunkType === 'method' && !hit.name?.trim())) {
      throw new Error(`rag.search 第 ${i + 1} 条候选的路径、类型或名称无效（${tgt.q ?? tgt.path}）`)
    }
  }
  const path = normalizePath(tgt.path)
  for (let i = 0; i < results.length; i++) {
    const fp = normalizePath(results[i].filePath)
    const name = String(results[i].name ?? '')
    if (tgt.method) {
      // Java 块名为「类.返回类型 方法(参数类型)」。保留空格边界和大小写，避免命中同名片段。
      if (results[i].chunkType === 'method' && (fp === path || fp.endsWith('/' + path))
        && name.endsWith(' ' + tgt.method)) return i + 1
    } else if (fp.includes(path) && (!tgt.name || name.toLowerCase().includes(tgt.name.toLowerCase()))) {
      return i + 1
    }
  }
  return null
}
