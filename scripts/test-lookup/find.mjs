import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { commandFor, locate, parseCatalog } from './catalog.mjs'
import { search } from './search.mjs'

const help = [
  'node scripts/test-lookup/find.mjs <关键词> [--platform java|desktop] [--limit 1..50] [--json]',
  'node scripts/test-lookup/find.mjs --check',
  'node scripts/test-lookup/find.mjs --help',
  '',
  '用故障描述、文件路径或测试名查找回归用例，默认返回前 5 条。',
  '例如 node scripts/test-lookup/find.mjs "短期记忆 压缩" --platform java',
  '只显示命令。请在仓库根目录手动执行需要的测试。'
].join('\n')

function options(args) {
  const { values, positionals, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: {
      platform: { type: 'string' }, limit: { type: 'string' },
      json: { type: 'boolean' }, check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
    }
  })
  if (values.help || values.check) {
    if (args.length !== 1) throw new Error('--help 和 --check 需单独使用')
    return values
  }
  if (tokens.filter(t => t.kind === 'option').length !== Object.keys(values).length) {
    throw new Error('同一选项只能使用一次')
  }
  const query = positionals.join(' ').trim()
  if (!query) throw new Error('请输入关键词')
  if (values.platform !== undefined && !['java', 'desktop'].includes(values.platform)) {
    throw new Error('--platform 只支持 java 或 desktop')
  }
  const limit = values.limit ?? '5'
  if (!/^[1-9]\d?$/.test(limit) || Number(limit) > 50) throw new Error('--limit 需要 1 到 50 的整数')
  return { ...values, query, limit: Number(limit) }
}

function main(args) {
  let opts
  try {
    opts = options(args)
  } catch (err) {
    console.error(err.message + '\n' + help)
    process.exitCode = 64
    return
  }
  if (opts.help) return console.log(help)
  const rows = parseCatalog(readFileSync(new URL('cases.jsonl', import.meta.url), 'utf8'))
  const base = new URL('../../', import.meta.url)
  const selected = opts.check ? rows : search(rows, opts.query, opts)
  const hits = selected.map(row => {
    const line = locate(row, readFileSync(new URL(row.path, base), 'utf8'))
    return { ...row, line, command: commandFor(row) }
  })
  if (opts.check) return console.log('已核对 ' + hits.length + ' 个测试声明。')
  if (opts.json) return console.log(JSON.stringify(hits, null, 2))
  if (!hits.length) return console.log('未找到匹配的测试，请尝试更短的关键词。')
  for (const hit of hits) {
    console.log([hit.q, hit.path + ':' + hit.line, hit.test, hit.command, ''].join('\n'))
  }
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
