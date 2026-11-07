#!/usr/bin/env node
// 代码检索质量评测：对冻结的查询集逐条跑 rag.search，算 R@k / MRR@10。
//
// **刻意驱动真实实现**：走 app-server 的 `rag.search` RPC，也就是真实的
// `CodeRetriever.hybridSearch` + 真实的 `RagQueryTokenizer`(jieba) + 真实的打分。
// 不做任何本地复刻 —— 复刻会和实现漂，而漂了之后评测报的是复刻的分数，不是产品的分数。
//
// 用法: node eval.mjs <jar> <queryset> [--list-groups | --group 名称] [--out result.json] [--baseline prev.json] [--topk 10]
// 环境:
//   WRAITH_EVAL_HOME    -> -Duser.home(隔离 ~/.wraith:用另一份 config + 另一份索引库)
//   WRAITH_EVAL_RAGDIR  -> -Dwraith.rag.dir(只隔离索引库,config 仍用真实的)
//   WRAITH_EVAL_TIMEOUT -> 每次 RPC 的超时秒数，默认 600
//
// 只读：rag.search 不写索引、不写 config。
//
// 协议(实证自 AppServer.java)：newline-delimited JSON-RPC over stdio。
//   session.start → rag.status → rag.search{query,topK} × N → shutdown

import { spawn } from 'node:child_process'
import { parseArgs } from 'node:util'
import { createCaller } from './rpc.mjs'
import fs from 'node:fs'
import { rankOf, summarize, summarizeGroups } from './score.mjs'
import { compare } from './baseline.mjs'
import { parseQueries } from './queries.mjs'
import { checkDestination, writeReport } from './report.mjs'
import crypto from 'node:crypto'

const args = process.argv.slice(2)
const jar = args[0]
const qsPath = args[1]
if (!jar || !qsPath) {
  console.error('用法: node eval.mjs <jar> <queryset> [--list-groups | --group 名称] [--out r.json] [--baseline prev.json] [--topk 10]')
  process.exit(64)
}
let options
try {
  const parsed = parseArgs({
    args: args.slice(2), tokens: true,
    options: {
      'list-groups': { type: 'boolean' }, group: { type: 'string' },
      out: { type: 'string' }, baseline: { type: 'string' }, topk: { type: 'string' }
    }
  })
  options = parsed.values
  const flags = parsed.tokens.filter(token => token.kind === 'option')
  const seen = new Set()
  for (const { name } of flags) {
    if (seen.has(name)) throw new Error(`请勿重复传入 --${name}`)
    seen.add(name)
  }
  if (options['list-groups'] && flags.length > 1) throw new Error('--list-groups 需要单独使用')
} catch (e) {
  console.error(e.message)
  process.exit(64)
}
const outPath = options.out
const basePath = options.baseline
const topK = Number(options.topk ?? 10)
if (!Number.isInteger(topK) || topK < 10 || topK > 2147483647) {
  console.error('--topk 需要至少为 10 的整数，才能计算 R@10 和 MRR@10')
  process.exit(64)
}

let raw, QS
try {
  raw = fs.readFileSync(qsPath, 'utf8')
  QS = parseQueries(raw, qsPath)
} catch (e) {
  console.error(`查询集 ${qsPath} 无效 ${e.message}`)
  process.exit(64)
}

const groupOf = row => row.group || '未分组'
if (options['list-groups']) {
  const counts = new Map()
  for (const row of QS) {
    const key = groupOf(row)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  fs.writeFileSync(1, JSON.stringify(Object.fromEntries(counts), null, 2) + '\n')
  process.exit(0)
}

const selectedGroup = options.group?.trim() ?? null
if (selectedGroup !== null) {
  QS = QS.filter(q => groupOf(q) === selectedGroup)
  if (!QS.length) {
    console.error('--group 需要一个有效的完整组名，请用 --list-groups 查看可选项')
    process.exit(64)
  }
}
// 按组评测只对实际执行的题目做摘要，其他组加题不影响这组的基线。
const qsMd5 = crypto.createHash('md5').update(selectedGroup === null ? raw : JSON.stringify(QS)).digest('hex')

// 基线先做结构检查，避免跑完整套检索后才发现文件不可用。
let prev
if (basePath !== undefined) {
  try {
    prev = JSON.parse(fs.readFileSync(basePath, 'utf8').replace(/^\uFEFF/, ''))
    if (!Array.isArray(prev?.rows) || !prev.rows.length ||
        prev.rows.some(row => typeof row?.q !== 'string' || !row.q.trim())) {
      throw new Error('需要非空 rows 数组且每行都包含问题 q')
    }
  } catch (e) {
    console.error(`基线 ${basePath} 无效 ${e.message}`)
    process.exit(64)
  }
}

if (outPath !== undefined) {
  try { checkDestination(outPath, [jar, qsPath, basePath]) } catch (e) {
    console.error(`--out ${outPath} 无效 ${e.message}`)
    process.exit(64)
  }
}

const timeoutMs = Number(process.env.WRAITH_EVAL_TIMEOUT ?? 600) * 1000
if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
  console.error('WRAITH_EVAL_TIMEOUT 需要 0.001 至 2147483.647 之间的秒数')
  process.exit(64)
}

const jvmArgs = []
if (process.env.WRAITH_EVAL_HOME) jvmArgs.push(`-Duser.home=${process.env.WRAITH_EVAL_HOME}`)
if (process.env.WRAITH_EVAL_RAGDIR) jvmArgs.push(`-Dwraith.rag.dir=${process.env.WRAITH_EVAL_RAGDIR}`)

const child = spawn('java', [...jvmArgs, '-jar', jar, 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'] })
child.stderr.on('data', () => {})   // JVM 的 native-access 警告等，与评测无关

const call = createCaller(child, timeoutMs)

async function main() {
  await call('session.start')
  const index = await call('rag.status')
  if (index?.error) throw new Error(`rag.status 失败 ${index.error}`)
  if (!index?.indexed || !(index.chunkCount > 0)) {
    throw new Error('当前工作区的索引为空，请先在同一工作区运行 /index')
  }

  const rows = []
  for (const q of QS) {
    const r = await call('rag.search', { query: q.q, topK })
    if (r?.error) {
      // 索引没建 / 维度不一致 都会走到这里 —— 必须显式失败，不能当成「0 分」混进指标
      throw new Error(`rag.search 失败(${q.q}): ${r.error}`)
    }
    if (!Array.isArray(r?.results)) throw new Error(`rag.search 返回缺少 results 数组（${q.q}）`)
    const results = r.results
    rows.push({ q: q.q, path: q.path, name: q.name, method: q.method,
      group: q.group ?? '', rank: rankOf(results, q), returned: results.length })
  }
  await call('shutdown')
  child.stdin.end()

  const metrics = summarize(rows)
  const n = metrics.n

  console.log(`查询集 ${qsPath}  md5=${qsMd5}  n=${n}  topK=${topK}`)
  console.log('')
  console.log('查询'.padEnd(44) + '名次  组')
  console.log('-'.repeat(56))
  for (const x of rows) console.log(x.q.slice(0, 42).padEnd(44) + String(x.rank ?? '-').padStart(4) + '  ' + x.group)
  console.log('-'.repeat(56))
  console.log(`R@1 ${metrics.R1.toFixed(1)}%  R@3 ${metrics.R3.toFixed(1)}%  R@5 ${metrics.R5.toFixed(1)}%  R@10 ${metrics.R10.toFixed(1)}%  MRR@10 ${metrics.MRR.toFixed(4)}  未命中 ${metrics.misses}/${n}`)

  const groups = summarizeGroups(rows)
  for (const [name, g] of Object.entries(groups)) {
    console.log(`  ${name}  n=${g.n}  R@3 ${g.R3.toFixed(1)}%  R@10 ${g.R10.toFixed(1)}%  MRR@10 ${g.MRR.toFixed(4)}  未命中 ${g.misses}`)
  }
  const report = { querysetPath: qsPath, querysetMd5: qsMd5, selectedGroup, topK, index, metrics, groups, rows }
  if (prev) {
    report.comparison = compare(prev, report)
    const { better, worse, same, unknown, deltas, total } = report.comparison
    console.log('')
    console.log(`对比基线 ${basePath}:  好 ${better} / 差 ${worse} / 不变 ${same} / 不可比较 ${unknown}`)
    if (total) {
      const relative = total.relative == null ? '' : ` (${total.relative.toFixed(1)}%)`
      console.log(`  MRR@10 ${total.before.toFixed(4)} → ${total.after.toFixed(4)}${relative}`)
    } else {
      console.log('  题集或 topK 不一致，或部分答案、名次无法核实，跳过总分对比。')
    }
    for (const [d, q, b, a] of deltas) console.log(`  ${d} ${q.slice(0, 40).padEnd(42)} ${b ?? '-'} → ${a ?? '-'}`)
  }

  if (outPath) {
    writeReport(outPath, report)
    console.log(`\n已写 ${outPath}`)
  }
  child.kill()
}

main().catch((e) => { console.error('评测失败:', e.message); child.kill(); process.exitCode = 1 })
