import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeReport } from './report.mjs'

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wraith-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

test('首次保存到多层目录，保留 UTF-8 题目和空名次', t => {
  const dir = join(sandbox(t), '评测 结果', '检索')
  const out = join(dir, 'latest.json')
  const data = { rows: [{ q: '如何恢复会话？', rank: null }] }
  writeReport(out, data)
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), data)
  assert.deepEqual(readdirSync(dir), ['latest.json'])
})

test('用写好的新文件替换旧报告，避免原地截断', t => {
  const dir = sandbox(t)
  const out = join(dir, 'latest.json')
  writeFileSync(out, '{"version":1}')
  const oldFile = statSync(out, { bigint: true }).ino
  writeReport(out, { version: 2 })
  assert.notEqual(statSync(out, { bigint: true }).ino, oldFile)
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { version: 2 })
  assert.deepEqual(readdirSync(dir), ['latest.json'])
})

test('报告无法序列化时保留原文件', t => {
  const dir = sandbox(t)
  const out = join(dir, 'latest.json')
  writeFileSync(out, '{"version":1}')
  const circular = {}
  circular.self = circular
  assert.throws(() => writeReport(out, circular), TypeError)
  assert.equal(readFileSync(out, 'utf8'), '{"version":1}')
  assert.deepEqual(readdirSync(dir), ['latest.json'])
})

test('输出路径是已有目录时保留其中的报告，清理未能发布的临时文件', t => {
  const dir = sandbox(t)
  const folder = join(dir, 'reports')
  mkdirSync(folder)
  const before = join(folder, 'baseline.json')
  writeFileSync(before, '{"version":1}')
  assert.throws(() => writeReport(folder, { version: 2 }))
  assert.equal(readFileSync(before, 'utf8'), '{"version":1}')
  assert.deepEqual(readdirSync(dir), ['reports'])
})
