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
  function disconnected(reason) {
    const waiting = pending ? `等待 ${pending.method} 时，` : ''
    stop(new Error(`${waiting}app-server ${reason}，请检查 JAR 和 Java 环境`))
  }
  child.once('close', (code, signal) => disconnected(`已退出 (${signal ?? code})`))
  const lines = readline.createInterface({ input: child.stdout })
  lines.on('error', stop)
  // 正常 EOF 由 readline 消费完最后一行；管道被销毁时可能只有 close，没有 end。
  child.stdout.once('close', () => lines.close())
  lines.once('close', () => {
    // JVM 退出时 EOF 常先到，短暂等候 close，以便优先报告退出码或信号。
    setTimeout(() => disconnected('stdout 已关闭'), 50).unref()
  })
  lines.on('line', line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (!pending || msg?.id !== pending.id) return
    if (msg.error) pending.reject(new Error(`${pending.method} 失败 ${msg.error.message ?? msg.error.code}`))
    else if (Object.hasOwn(msg, 'result')) pending.resolve(msg.result)
    else pending.reject(new Error(`${pending.method} 响应无效，缺少 result 或有效的 error`))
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
