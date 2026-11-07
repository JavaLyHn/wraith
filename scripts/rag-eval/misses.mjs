import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { validRank } from './baseline.mjs'
import { rr10 } from './score.mjs'

function misses(report, group) {
  const { topK, rows } = report ?? {}
  if (!Number.isSafeInteger(topK) || topK < 10) throw new Error('topK 必须为至少 10 的整数')
  if (!Array.isArray(rows) || !rows.length) throw new Error('缺少非空 rows 数组')
  for (const [i, row] of rows.entries()) {
    const where = `第 ${i + 1} 题`
    if (typeof row?.q !== 'string' || !row.q.trim()) throw new Error(`${where} 缺少问题文本`)
    if (!validRank(row, topK)) throw new Error(`${where} 的 rank 或 returned 无效`)
    // 早期报告没有保存答案字段，仍可按原问题和名次定位。
    for (const field of ['path', 'name', 'method', 'group']) {
      if (row[field] != null && typeof row[field] !== 'string') throw new Error(`${where} 的 ${field} 无效`)
    }
    row.group = row.group?.trim() || '未分组'
  }
  const selected = group == null ? rows : rows.filter(row => row.group === group)
  if (!selected.length) throw new Error(`--group 找不到分组「${group}」`)
  return selected.filter(row => rr10(row.rank) === 0)
}

const [file, ...args] = process.argv.slice(2)
try {
  if (!file || file.startsWith('--')) throw new Error('用法: node misses.mjs <report.json | -> [--group 完整组名]')
  const { values } = parseArgs({ args, options: { group: { type: 'string', multiple: true } } })
  if (values.group?.length > 1) throw new Error('请勿重复传入 --group')
  const text = readFileSync(file === '-' ? 0 : file, 'utf8').replace(/^\uFEFF/, '')
  const result = misses(JSON.parse(text), values.group?.[0].trim())
  console.log(JSON.stringify(result, null, 2))
} catch (e) {
  console.error(`无法筛选评测报告 ${file ?? ''} ${e.message}`)
  process.exitCode = 64
}
