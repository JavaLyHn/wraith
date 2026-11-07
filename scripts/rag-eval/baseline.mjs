import { rr10 as rr, summarize } from './score.mjs'

// 未命中必须显式记录为 null。旧报告可能没有 returned，仍可用 topK 校验上界。
export function validRank(row, topK) {
  const { rank, returned = topK } = row
  if (!Number.isInteger(returned) || returned < 0 || returned > topK) return false
  return rank === null || (Number.isInteger(rank) && rank >= 1 && rank <= returned)
}

export function compare(prev, current) {
  const { rows, topK } = current
  // hybridSearch 的候选池随 topK 变化，即使只比较前十名也要保持相同深度。
  if (!Number.isInteger(topK) || topK < 10 || prev.topK !== topK) {
    return { better: 0, worse: 0, same: 0, unknown: rows.length, deltas: [], total: null }
  }
  const byQ = new Map()
  for (const row of prev.rows) {
    // 旧版题库允许重复问题，无法确认哪一个名次是基线。
    byQ.set(row.q, byQ.has(row.q) ? null : row)
  }
  const sameSet = Boolean(prev.querysetMd5) && prev.querysetMd5 === current.querysetMd5
  let better = 0, worse = 0, same = 0, unknown = 0
  const deltas = []
  for (const x of rows) {
    const old = byQ.get(x.q)
    // 旧报告没写答案。只有题集完全相同时，才能确定同一问题的答案没有变。
    const matches = old?.path
      ? old.path === x.path && (old.name ?? null) === (x.name ?? null) && old.method === x.method
      : sameSet
    if (!old || !matches || !validRank(old, topK) || !validRank(x, topK)) { unknown++; continue }
    const b = old.rank
    if (rr(x.rank) > rr(b)) { better++; deltas.push(['↑', x.q, b, x.rank]) }
    else if (rr(x.rank) < rr(b)) { worse++; deltas.push(['↓', x.q, b, x.rank]) }
    else same++
  }
  let total = null
  if (sameSet && !unknown && rows.length === prev.rows.length) {
    const before = summarize(prev.rows).MRR
    const after = summarize(rows).MRR
    total = { before, after, relative: before === 0 ? null : (after / before - 1) * 100 }
  }
  return { better, worse, same, unknown, deltas, total }
}
