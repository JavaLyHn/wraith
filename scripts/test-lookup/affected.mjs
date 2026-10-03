import { readFileSync, statSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { parseCatalog } from './catalog.mjs'
import { parseImpact, recommend } from './impact.mjs'

const usage = [
  'node scripts/test-lookup/affected.mjs [--json] [--strict] <仓库相对路径> [更多文件...]',
  'git diff --name-only -z HEAD | node scripts/test-lookup/affected.mjs --stdin [--json] [--strict]',
  'node scripts/test-lookup/affected.mjs --check',
  'node scripts/test-lookup/affected.mjs --help',
  '',
  '按改动的源码或测试文件列出回归建议。只生成命令，不执行测试。',
  '--strict 在遇到未收录路径时返回 2，仍然输出已知测试。',
  '例如 node scripts/test-lookup/affected.mjs src/main/java/com/lyhn/wraith/plan/ExecutionPlan.java'
].join('\n')

function options(args) {
  const { values, positionals, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: {
      json: { type: 'boolean' }, stdin: { type: 'boolean' }, strict: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }, check: { type: 'boolean' }
    }
  })
  if (values.help || values.check) {
    if (args.length !== 1) throw new Error('--help 和 --check 需单独使用')
  } else {
    if (tokens.filter(t => t.kind === 'option').length !== Object.keys(values).length) {
      throw new Error('同一选项只能使用一次')
    }
    if (values.stdin && positionals.length) throw new Error('--stdin 不能和文件参数混用')
    if (!values.stdin && (!positionals.length || positionals.some(s => !s.trim()))) {
      throw new Error('请提供源文件路径')
    }
  }
  return { ...values, paths: positionals }
}

function main(args) {
  let opts
  try { opts = options(args) } catch (error) {
    console.error(error.message + '\n' + usage)
    process.exitCode = 64
    return
  }
  if (opts.help) return console.log(usage)
  if (opts.stdin) {
    const input = readFileSync(0, 'utf8')
    // 文本管道可能加 BOM 或补一行。NUL 记录内部的换行是文件名的一部分。
    opts.paths = input.includes('\0')
      ? input.replace(/\0\r?\n$/, '\0').split('\0').filter(Boolean)
      : input.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
    if (!opts.paths.length && !opts.json) return console.log('未收到文件路径。')
  }
  const read = name => readFileSync(new URL(name, import.meta.url), 'utf8')
  const known = new Set(parseCatalog(read('cases.jsonl')).map(row => row.path))
  const index = parseImpact(read('impact.jsonl'), known)
  if (!opts.check) {
    for (const path of known) index.set(path, { tests: [path], focus: '测试文件本身有改动，请运行整个文件' })
  }
  const result = recommend(index, opts.check ? [...index.keys()] : opts.paths)
  const base = new URL('../../', import.meta.url)
  const checkFile = path => {
    if (!statSync(new URL(path, base), { throwIfNoEntry: false })?.isFile()) {
      throw new Error('文件缺失，请更新回归映射 ' + path)
    }
  }
  for (const suite of result.suites) checkFile(suite.path)
  if (opts.check) {
    for (const source of index.keys()) checkFile(source)
    return console.log('已核对 ' + index.size + ' 个源文件和 ' + result.suites.length + ' 个测试文件。')
  }
  if (opts.strict && result.unmapped.length) process.exitCode = 2
  if (opts.json) return console.log(JSON.stringify(result, null, 2))
  for (const suite of result.suites) {
    console.log(suite.path)
    for (const { source, focus } of suite.reasons) console.log('  ' + source + ' → ' + focus)
    console.log('  ' + suite.command + '\n')
  }
  if (result.unmapped.length) {
    for (const path of result.unmapped) console.log('未收录 ' + JSON.stringify(path))
    console.log('以上文件仍需人工确认回归范围。')
  }
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
