const [, , entry, fault, delay] = process.argv
let current
let start = 0
let cpu
let batches = 0
function receive(listener) {
  return data => {
    current = data
    if (data.method === 'deleted' && fault === 'delete-before') process.exit(74)
    if (data.method === 'append' && fault === 'before') process.exit(71)
    start = performance.now()
    cpu = process.cpuUsage()
    if (data.method === 'append' && ++batches <= 5 && (Number(delay) || fault === 'stall')) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, fault === 'stall' ? 10_000 : Number(delay))
    }
    listener({ data })
  }
}
process.parentPort = {
  on(name, listener) { process.on(name, receive(listener)) },
  once(name, listener) { process.once(name, receive(listener)) },
  postMessage(reply) {
    if (current.method === 'append' && fault === 'after' && !reply.error) process.exit(72)
    if (current.method === 'clear' && fault === 'clear' && !reply.error) process.exit(73)
    if (current.method === 'deleted' && fault === 'delete-after' && !reply.error) process.exit(75)
    if (current.method === 'append') {
      const { user, system } = process.cpuUsage(cpu)
      Object.assign(reply, { rss: process.memoryUsage.rss(), cpu: user + system, elapsed: performance.now() - start })
    }
    process.send(reply)
  },
}
if (fault === 'low-disk') require('node:fs').statfsSync = () => ({ bavail: 1, bsize: 4096 })
require(entry)
