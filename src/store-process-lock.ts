/**
 * 跨进程互斥（R1c · F01）：让不同进程对同一份聚合配置的事务串行执行。
 *
 * 为什么不用锁文件：`withStoreLock` 只在进程内排队，两个独立进程（宿主、CLI、
 * 第二个实例）各自读到同一份旧快照后整体换档，后写者会抹掉先写者的字段。
 * 文件锁需要一个“释放/回收”步骤去删除锁文件，而删除本身有竞态：两个等待者
 * 同时判定持有者已死，后到者会删掉先到者刚建的新锁，于是出现两个持有者。
 *
 * 这里改用操作系统对象：在 Windows 上监听一个由规范路径派生的具名管道名。
 * 同名管道全机器只允许一个监听者，进程退出（包括崩溃）时由系统自动关闭，
 * 不留下任何需要清理或抢夺的文件；其他平台使用系统临时目录内的 Unix 域套接字。
 *
 * 约束：
 *   - 必须在 `withStoreLock` 的回调内调用：同一进程内的调用者先由进程内队列
 *     排队，所以每个进程最多只有一个竞争者，不会在自己内部互等；
 *   - 名称只由解析后的绝对路径决定，不同数据根互不干扰；
 *   - 等待有上限，超时按失败关闭并说明原因，绝不抢夺：无法确认持有者状态时
 *     让调用方收到错误，比让两个写入者同时进入临界区更安全。
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createConnection, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'

/** 同一路径再次竞争时的最长等待；正常事务只占几毫秒。 */
export const PROCESS_LOCK_WAIT_MS = 15_000

/**
 * 判定「残留」需要连续确认的次数。
 *
 * Unix 上持有者正常 `close()` 后，套接字文件由内核稍后 unlink；等待方可能恰好在此期间
 * 看到 `EADDRINUSE` 且连接被拒，从而误判为残留。连续多确认几次并配合退避，正常关闭的
 * 窗口就会结束（文件消失、listen 成功）；只有真的被强杀留下的文件才会一直存在。
 */
const STALE_CONFIRMATIONS = 3

/** 由规范绝对路径派生全机器唯一的端点名。 */
export function processLockEndpoint(path: string): string {
  const digest = createHash('sha256').update(resolvePath(path)).digest('hex').slice(0, 32)
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\xdpool-aggregate-${digest}`
    : join(tmpdir(), `xdpool-aggregate-${digest}.sock`)
}

/**
 * 试听端点。拿不到时返回收到的错误码：Windows 上活持有者给出 EADDRINUSE；
 * 其他错误（EACCES/EPERM 等）可能是受限环境，也可能是别的会话的持有者，
 * 一律按“暂不可得”继续等待，但错误码会进入最终报文。
 */
async function tryListen(endpoint: string): Promise<{ server: Server } | { error: NodeJS.ErrnoException }> {
  return new Promise(resolve => {
    const server = createServer()
    let settled = false
    server.once('error', error => {
      if (settled) return
      settled = true
      resolve({ error: error as NodeJS.ErrnoException })
    })
    server.listen(endpoint, () => {
      if (settled) return
      settled = true
      resolve({ server })
    })
  })
}

function release(server: Server): Promise<void> {
  return new Promise(resolve => {
    server.close(() => resolve())
  })
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Unix 域套接字在持有者被强杀后会留下同名文件，之后任何进程都只能得到
 * EADDRINUSE。连接一次即可分辨：能连上说明持有者仍在；连接被拒说明是失联
 * 残留。残留文件不自动删除，也不抢锁 —— 报错里给出路径，由人工确认后处理。
 */
function endpointIsStale(endpoint: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(endpoint)
    socket.once('connect', () => { socket.destroy(); resolve(false) })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy()
      resolve(error.code === 'ECONNREFUSED' || error.code === 'ENOENT')
    })
  })
}

/**
 * 在跨进程互斥下运行 `work`。拿不到锁时按退避轮询等待，超过 `waitMs` 仍拿不到
 * 则抛错；拿到后无论 `work` 成败都释放。
 */
export async function withProcessLock<T>(
  path: string,
  work: () => Promise<T>,
  waitMs: number = PROCESS_LOCK_WAIT_MS,
): Promise<T> {
  const endpoint = processLockEndpoint(path)
  const deadline = Date.now() + waitMs
  let delay = 5
  let server: Server | undefined
  let lastCode = 'unknown'
  let staleChecks = 0
  while (server === undefined) {
    const attempt = await tryListen(endpoint)
    if ('server' in attempt) {
      server = attempt.server
      break
    }
    lastCode = attempt.error.code ?? String(attempt.error)
    if (process.platform !== 'win32' && lastCode === 'EADDRINUSE' && await endpointIsStale(endpoint)) {
      staleChecks += 1
      // 连续确认仍在才算残留；期间文件被正常关闭流程删掉的话，下一轮 listen 就会成功。
      if (staleChecks >= STALE_CONFIRMATIONS && existsSync(endpoint)) {
        throw new Error(`聚合配置的跨进程锁残留（${endpoint}）：上一次持有者异常退出，且没有进程正在使用它；请确认没有其他实例正在写入后，人工移走该文件再重试`)
      }
    } else {
      staleChecks = 0
    }
    if (Date.now() >= deadline) {
      throw new Error(`无法取得聚合配置的跨进程锁（${endpoint}，最后一次错误 ${lastCode}）：等待 ${waitMs}ms 后仍未取得，已放弃本次写入以避免相互覆盖`)
    }
    await sleep(delay)
    delay = Math.min(delay * 2, 100)
  }
  try {
    return await work()
  } finally {
    await release(server)
  }
}
