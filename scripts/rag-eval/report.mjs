import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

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
