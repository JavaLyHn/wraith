const normalizePath = value => String(value ?? '').replaceAll('\\', '/').toLowerCase()

/** 正确答案在结果列表里的位置(1-based)；不在则 null。 */
export function rankOf(results, tgt) {
  const path = normalizePath(tgt.path)
  for (let i = 0; i < results.length; i++) {
    const fp = normalizePath(results[i].filePath)
    const name = String(results[i].name ?? '')
    if (tgt.method) {
      // Java 块名为「类.返回类型 方法(参数类型)」。保留空格边界和大小写，避免命中同名片段。
      if (results[i].chunkType === 'method' && (fp === path || fp.endsWith('/' + path))
        && name.endsWith(' ' + tgt.method)) return i + 1
    } else if (fp.includes(path) && (!tgt.name || name.toLowerCase().includes(tgt.name.toLowerCase()))) {
      return i + 1
    }
  }
  return null
}
