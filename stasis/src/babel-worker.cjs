'use strict'

const { Worker, MessageChannel, isMainThread, parentPort, workerData } = require('node:worker_threads')
const { once } = require('node:events')
const { availableParallelism } = require('node:os')

// CPU-bound, and esbuild fires many at once: a small pool, unref()ed so only a pending transform keeps the process alive.
// Babel is the project's: a pool per resolved @babel/core path, its workers loading that exact copy.
if (isMainThread) {
  const maxWorkers = availableParallelism() >= 4 ? 2 : 1
  const pools = new Map() // resolved @babel/core path -> [{ worker, busy }]

  const getWorker = (babelPath) => {
    if (!pools.has(babelPath)) pools.set(babelPath, [])
    const workers = pools.get(babelPath)

    const idle = workers.find((info) => info.busy === 0)
    if (idle) return idle

    if (workers.length < maxWorkers) {
      const worker = new Worker(__filename, { workerData: { babelPath } })
      worker.unref()
      // No 'error' listener: an unhandled error crashing the process is what's wanted.
      workers.unshift({ worker, busy: 0 })
    } else if (workers.length > 1) {
      workers.sort((a, b) => a.busy - b.busy)
    }

    return workers[0]
  }

  const transformAsync = async (babelPath, code, options) => {
    const info = getWorker(babelPath)
    info.busy++
    const channel = new MessageChannel()
    info.worker.postMessage({ port: channel.port1, code, options }, [channel.port1])
    const [{ result, error }] = await once(channel.port2, 'message')
    info.busy--
    if (error) throw error
    return result
  }

  module.exports = { transformAsync }
} else {
  const babel = require(workerData.babelPath)

  parentPort.on('message', ({ port, code: input, options }) => {
    try {
      // transformSync: the worker is already off the main thread, async only adds overhead
      const { code, map } = babel.transformSync(input, options)
      // only plain data crosses the port -- a full Babel result carries non-cloneable state
      port.postMessage({ result: { code, map } })
    } catch (error) {
      port.postMessage({ error })
    }

    port.close()
  })
}
