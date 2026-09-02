const normalizePath = value => String(value ?? '').replaceAll('\\', '/').toLowerCase()

/** 正确答案在结果列表里的位置(1-based)；不在则 null。 */
export function rankOf(results, tgt) {
  const path = normalizePath(tgt.path)
  for (let i = 0; i < results.length; i++) {
    const fp = normalizePath(results[i].filePath)
    const nm = String(results[i].name ?? '').toLowerCase()
    if (fp.includes(path) && (!tgt.name || nm.includes(tgt.name.toLowerCase()))) return i + 1
  }
  return null
}
