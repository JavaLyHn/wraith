import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// 路径别名和硬链接可能指向同一个输入。新文件没有 inode，仍需检查规范路径。
export function checkDestination(outPath, inputs) {
  if (!outPath.trim()) throw new Error('请提供报告文件名')
  const dest = statSync(outPath, { bigint: true, throwIfNoEntry: false })
  if (dest && !dest.isFile()) throw new Error('输出路径必须是普通文件')
  for (const input of inputs) {
    if (!input) continue
    const src = dest && statSync(input, { bigint: true, throwIfNoEntry: false })
    if (resolve(outPath) === resolve(input) || (src && src.dev === dest.dev && src.ino === dest.ino)) {
      throw new Error(`不能覆盖输入文件 ${input}`)
    }
  }
}

export function writeReport(outPath, report) {
  const json = JSON.stringify(report, null, 1)
  const dir = dirname(outPath)
  mkdirSync(dir, { recursive: true })
  // 同目录替换，避免写到一半时读者看到残缺的 JSON。
  const tmp = join(dir, `.rag-eval-${randomUUID()}.tmp`)
  const fd = openSync(tmp, 'wx')
  try {
    try {
      writeFileSync(fd, json, 'utf8')
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, outPath)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}
