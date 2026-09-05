import readline from 'node:readline'

/** 评测按顺序发请求。每次只等待自身的 id，忽略通知和启动横幅。 */
export function createCaller(child, timeoutMs) {
  let nextId = 1
  let pending
  let failure
  function stop(error) {
    failure ??= error
    pending?.reject(failure)
  }
  child.once('error', stop)
  child.stdin.on('error', stop)
  child.once('close', (code, signal) => stop(new Error(`app-server 已退出 (${signal ?? code})，请检查 JAR 和 Java 环境`)))
  const lines = readline.createInterface({ input: child.stdout })
  lines.on('error', stop)
  lines.on('line', line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (!pending || msg?.id !== pending.id) return
    if (msg.error) pending.reject(new Error(`${pending.method} 失败 ${msg.error.message ?? msg.error.code}`))
    else pending.resolve(msg.result)
  })
  return async function call(method, params = {}) {
    if (failure) throw failure
    if (pending) throw new Error(`尚在等待 ${pending.method}`)
    const id = nextId++
    let timer
    try {
      return await new Promise((resolve, reject) => {
        pending = { id, method, resolve, reject }
        timer = setTimeout(() => reject(new Error(`${method} 超时`)), timeoutMs)
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    } finally {
      clearTimeout(timer)
      pending = undefined
    }
  }
}
