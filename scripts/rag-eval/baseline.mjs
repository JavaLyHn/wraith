import { rr10 as rr, summarize } from './score.mjs'

export function compare(prev, current) {
  const rows = current.rows
  const byQ = new Map(prev.rows.map(x => [x.q, x]))
  const sameSet = Boolean(prev.querysetMd5) && prev.querysetMd5 === current.querysetMd5
  let better = 0, worse = 0, same = 0, unknown = 0
  const deltas = []
  for (const x of rows) {
    const old = byQ.get(x.q)
    // 旧报告没写答案。只有题集完全相同时，才能确定同一问题的答案没有变。
    const matches = old?.path
      ? old.path === x.path && (old.name ?? null) === (x.name ?? null) && old.method === x.method
      : sameSet
    if (!old || !matches) { unknown++; continue }
    const b = old.rank
    if (rr(x.rank) > rr(b)) { better++; deltas.push(['↑', x.q, b, x.rank]) }
    else if (rr(x.rank) < rr(b)) { worse++; deltas.push(['↓', x.q, b, x.rank]) }
    else same++
  }
  let total = null
  if (sameSet && !unknown && rows.length === prev.rows.length && prev.topK === current.topK) {
    const before = summarize(prev.rows).MRR
    const after = summarize(rows).MRR
    total = { before, after, relative: before === 0 ? null : (after / before - 1) * 100 }
  }
  return { better, worse, same, unknown, deltas, total }
}
