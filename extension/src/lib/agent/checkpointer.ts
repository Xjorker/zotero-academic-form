/**
 * 浏览器端 IndexedDB Checkpointer。
 *
 * 为什么需要：MV3 service worker 空闲约 30 秒即被回收，Side Panel 也可能被关闭；
 * LangGraph 官方的 saver 只有内存版和服务端数据库版，没有浏览器版。
 * 有了持久化 checkpointer，图在中断（interrupt）或进程被杀后可以从最近的 checkpoint 恢复。
 *
 * 实现要点（对照官方 MemorySaver 的语义）：
 * - `put` / `putWrites` 只有在 IndexedDB 事务**完成**后才 resolve（持久化屏障）；
 * - `getTuple` / `list` 返回的 pendingWrites 必须按 `writesSortKey` 排序，
 *   否则顺序敏感的 reducer 会重建出不同的状态；
 * - 值一律用官方 serializer 序列化后存字节，不存活对象；
 * - 存储键用 JSON 数组拼接，避免 `__proto__` 之类的原型污染键。
 */
import {
  BaseCheckpointSaver,
  WRITES_IDX_MAP,
  compareWritesSortKeys,
  copyCheckpoint,
  getCheckpointId,
  writesSortKey,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
  type SerializerProtocol,
} from '@langchain/langgraph-checkpoint'
import type { RunnableConfig } from '@langchain/core/runnables'

const DB_NAME = 'resume-form-filler-agent'
const DB_VERSION = 1
const STORE_CHECKPOINTS = 'checkpoints'
const STORE_WRITES = 'writes'

interface CheckpointRow {
  key: string
  threadId: string
  ns: string
  checkpointId: string
  checkpointType: string
  checkpoint: Uint8Array
  metadataType: string
  metadata: Uint8Array
  parentCheckpointId?: string
}

interface WriteRow {
  key: string
  threadId: string
  ns: string
  checkpointId: string
  taskId: string
  idx: number
  channel: string
  valueType: string
  value: Uint8Array
  taskPath: string
}

function checkpointKey(threadId: string, ns: string, checkpointId: string): string {
  return JSON.stringify([threadId, ns, checkpointId])
}

function writeKey(
  threadId: string,
  ns: string,
  checkpointId: string,
  taskId: string,
  idx: number,
): string {
  return JSON.stringify([threadId, ns, checkpointId, taskId, idx])
}

function assertId(field: string, value: unknown, allowEmpty = false): string {
  if (typeof value !== 'string') {
    throw new Error(`checkpointer: configurable.${field} 必须是字符串`)
  }
  if (!allowEmpty && value === '') {
    throw new Error(`checkpointer: configurable.${field} 不能为空`)
  }
  return value
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_CHECKPOINTS)) {
        const store = db.createObjectStore(STORE_CHECKPOINTS, { keyPath: 'key' })
        store.createIndex('thread', 'threadId', { unique: false })
        store.createIndex('thread_ns', ['threadId', 'ns'], { unique: false })
      }
      if (!db.objectStoreNames.contains(STORE_WRITES)) {
        const store = db.createObjectStore(STORE_WRITES, { keyPath: 'key' })
        store.createIndex('thread', 'threadId', { unique: false })
        store.createIndex('checkpoint', ['threadId', 'ns', 'checkpointId'], { unique: false })
      }
    }
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => {
        db.close()
        dbPromise = null
      }
      db.onclose = () => {
        dbPromise = null
      }
      resolve(db)
    }
    req.onerror = () => {
      dbPromise = null
      reject(req.error ?? new Error('打开 agent IndexedDB 失败'))
    }
    req.onblocked = () => {
      dbPromise = null
      reject(new Error('agent IndexedDB 被其他页面占用，请关闭其它标签页后重试'))
    }
  })
  return dbPromise
}

/** 事务完成屏障：只有 commit 之后才 resolve */
function runTx<T>(
  storeNames: string[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        let tx: IDBTransaction
        try {
          tx = db.transaction(storeNames, mode)
        } catch (err) {
          reject(err)
          return
        }
        let result: T
        let settled = false
        tx.oncomplete = () => {
          if (settled) return
          settled = true
          resolve(result)
        }
        tx.onerror = () => {
          if (settled) return
          settled = true
          reject(tx.error ?? new Error('IndexedDB 事务失败'))
        }
        tx.onabort = () => {
          if (settled) return
          settled = true
          reject(tx.error ?? new Error('IndexedDB 事务被中止'))
        }
        Promise.resolve(fn(tx)).then(
          (value) => {
            result = value
          },
          (err) => {
            if (settled) return
            settled = true
            reject(err)
            try {
              tx.abort()
            } catch {
              /* 事务可能已结束 */
            }
          },
        )
      }),
  )
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 请求失败'))
  })
}

function toUint8(data: Uint8Array | string): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data
}

export interface IndexedDBSaverOptions {
  /** 保留的 checkpoint 数量上限（每个 thread），超出后清理最旧的 */
  maxCheckpointsPerThread?: number
  serde?: SerializerProtocol
}

export class IndexedDBSaver extends BaseCheckpointSaver<number> {
  private readonly maxPerThread: number

  constructor(options: IndexedDBSaverOptions = {}) {
    super(options.serde)
    this.maxPerThread = options.maxCheckpointsPerThread ?? 40
  }

  private async orderedWrites(
    threadId: string,
    ns: string,
    checkpointId: string,
  ): Promise<Array<[string, string, string, Uint8Array]>> {
    const rows = await runTx([STORE_WRITES], 'readonly', (tx) =>
      reqToPromise<WriteRow[]>(
        tx
          .objectStore(STORE_WRITES)
          .index('checkpoint')
          .getAll(IDBKeyRange.only([threadId, ns, checkpointId])),
      ),
    )
    const keyed = rows.map((row) => ({
      sortKey: writesSortKey(row.taskPath ?? '', row.taskId, row.idx),
      row,
    }))
    keyed.sort((a, b) => compareWritesSortKeys(a.sortKey, b.sortKey))
    return keyed.map(({ row }) => [row.taskId, row.channel, row.valueType, row.value])
  }

  private async deserializeWrites(
    ordered: Array<[string, string, string, Uint8Array]>,
  ): Promise<Array<[string, string, unknown]>> {
    return Promise.all(
      ordered.map(
        async ([taskId, channel, valueType, value]) =>
          [taskId, channel, await this.serde.loadsTyped(valueType, value)] as [string, string, unknown],
      ),
    )
  }

  private async toTuple(
    row: CheckpointRow,
    pendingWrites: Array<[string, string, unknown]>,
  ): Promise<CheckpointTuple> {
    const checkpoint = (await this.serde.loadsTyped(
      row.checkpointType,
      row.checkpoint,
    )) as Checkpoint
    const metadata = (await this.serde.loadsTyped(row.metadataType, row.metadata)) as CheckpointMetadata
    const tuple: CheckpointTuple = {
      config: {
        configurable: {
          thread_id: row.threadId,
          checkpoint_ns: row.ns,
          checkpoint_id: row.checkpointId,
        },
      },
      checkpoint,
      metadata,
      pendingWrites,
    }
    if (row.parentCheckpointId !== undefined) {
      tuple.parentConfig = {
        configurable: {
          thread_id: row.threadId,
          checkpoint_ns: row.ns,
          checkpoint_id: row.parentCheckpointId,
        },
      }
    }
    return tuple
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const threadId = assertId('thread_id', config.configurable?.thread_id)
    const ns = assertId('checkpoint_ns', config.configurable?.checkpoint_ns ?? '', true)
    const checkpointId = getCheckpointId(config)

    const row = await runTx([STORE_CHECKPOINTS], 'readonly', async (tx) => {
      const store = tx.objectStore(STORE_CHECKPOINTS)
      if (checkpointId) {
        return reqToPromise<CheckpointRow | undefined>(
          store.get(checkpointKey(threadId, ns, checkpointId)),
        )
      }
      const all = await reqToPromise<CheckpointRow[]>(
        store.index('thread_ns').getAll(IDBKeyRange.only([threadId, ns])),
      )
      return all.sort((a, b) => (a.checkpointId < b.checkpointId ? 1 : -1))[0]
    })
    if (!row) return undefined

    const ordered = await this.orderedWrites(threadId, ns, row.checkpointId)
    return this.toTuple(row, await this.deserializeWrites(ordered))
  }

  async *list(
    config: RunnableConfig,
    options?: CheckpointListOptions,
  ): AsyncGenerator<CheckpointTuple> {
    let { before, limit, filter } = options ?? {}
    const threadId = config.configurable?.thread_id
    const nsFilter = config.configurable?.checkpoint_ns
    const idFilter = config.configurable?.checkpoint_id
    if (threadId !== undefined) assertId('thread_id', threadId)
    if (nsFilter !== undefined) assertId('checkpoint_ns', nsFilter, true)

    const rows = await runTx([STORE_CHECKPOINTS], 'readonly', async (tx) => {
      const store = tx.objectStore(STORE_CHECKPOINTS)
      if (threadId !== undefined) {
        const range =
          nsFilter === undefined
            ? IDBKeyRange.bound([threadId, ''], [threadId, '\uffff'])
            : IDBKeyRange.only([threadId, nsFilter])
        return reqToPromise<CheckpointRow[]>(store.index('thread_ns').getAll(range))
      }
      return reqToPromise<CheckpointRow[]>(store.getAll())
    })

    rows.sort((a, b) => (a.checkpointId < b.checkpointId ? 1 : -1))

    for (const row of rows) {
      if (idFilter && row.checkpointId !== idFilter) continue
      if (before?.configurable?.checkpoint_id && row.checkpointId >= before.configurable.checkpoint_id) {
        continue
      }
      const tuple = await this.toTuple(row, [])
      const metadataRecord = (tuple.metadata ?? {}) as Record<string, unknown>
      if (filter && !Object.entries(filter).every(([key, value]) => metadataRecord[key] === value)) {
        continue
      }
      const ordered = await this.orderedWrites(row.threadId, row.ns, row.checkpointId)
      tuple.pendingWrites = await this.deserializeWrites(ordered)
      if (limit !== undefined) {
        if (limit <= 0) break
        limit -= 1
      }
      yield tuple
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions?: ChannelVersions,
  ): Promise<RunnableConfig> {
    const threadId = assertId('thread_id', config.configurable?.thread_id)
    const ns = assertId('checkpoint_ns', config.configurable?.checkpoint_ns ?? '', true)
    const prepared = copyCheckpoint(checkpoint)
    const [[checkpointType, checkpointBytes], [metadataType, metadataBytes]] = await Promise.all([
      this.serde.dumpsTyped(prepared),
      this.serde.dumpsTyped(metadata),
    ])

    const row: CheckpointRow = {
      key: checkpointKey(threadId, ns, checkpoint.id),
      threadId,
      ns,
      checkpointId: checkpoint.id,
      checkpointType,
      checkpoint: toUint8(checkpointBytes),
      metadataType,
      metadata: toUint8(metadataBytes),
      parentCheckpointId: config.configurable?.checkpoint_id,
    }

    await runTx([STORE_CHECKPOINTS], 'readwrite', async (tx) => {
      const store = tx.objectStore(STORE_CHECKPOINTS)
      await reqToPromise(store.put(row))
      // 保留最近 N 个 checkpoint，避免无限增长
      const all = await reqToPromise<CheckpointRow[]>(
        store.index('thread_ns').getAll(IDBKeyRange.only([threadId, ns])),
      )
      if (all.length > this.maxPerThread) {
        const stale = all
          .sort((a, b) => (a.checkpointId < b.checkpointId ? -1 : 1))
          .slice(0, all.length - this.maxPerThread)
        for (const item of stale) await reqToPromise(store.delete(item.key))
      }
    })

    return {
      configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpoint.id },
    }
  }

  async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    taskPath?: string,
  ): Promise<void> {
    const threadId = assertId('thread_id', config.configurable?.thread_id)
    const ns = assertId('checkpoint_ns', config.configurable?.checkpoint_ns ?? '', true)
    const checkpointId = assertId('checkpoint_id', config.configurable?.checkpoint_id)
    assertId('task_id', taskId)

    const rows: WriteRow[] = await Promise.all(
      writes.map(async ([channel, value], idx) => {
        const [valueType, valueBytes] = await this.serde.dumpsTyped(value)
        const mappedIdx = WRITES_IDX_MAP[channel] ?? idx
        return {
          key: writeKey(threadId, ns, checkpointId, taskId, mappedIdx),
          threadId,
          ns,
          checkpointId,
          taskId,
          idx: mappedIdx,
          channel,
          valueType,
          value: toUint8(valueBytes),
          taskPath: taskPath ?? '',
        }
      }),
    )

    await runTx([STORE_WRITES], 'readwrite', async (tx) => {
      const store = tx.objectStore(STORE_WRITES)
      for (const row of rows) {
        // idx >= 0 表示普通写入，重复写入不覆盖（与 MemorySaver 一致）
        if (row.idx >= 0) {
          const existing = await reqToPromise(store.get(row.key))
          if (existing) continue
        }
        await reqToPromise(store.put(row))
      }
    })
  }

  async deleteThread(threadId: string): Promise<void> {
    assertId('thread_id', threadId)
    await runTx([STORE_CHECKPOINTS, STORE_WRITES], 'readwrite', async (tx) => {
      for (const name of [STORE_CHECKPOINTS, STORE_WRITES]) {
        const store = tx.objectStore(name)
        const rows = await reqToPromise<Array<{ key: string }>>(
          store.index('thread').getAll(IDBKeyRange.only(threadId)),
        )
        for (const row of rows) await reqToPromise(store.delete(row.key))
      }
    })
  }
}

/** 单例：图编译时复用同一个 saver */
let shared: IndexedDBSaver | null = null

export function getSharedSaver(): IndexedDBSaver {
  if (!shared) shared = new IndexedDBSaver()
  return shared
}

/** 关闭并清空 agent 状态库（一键清除数据时使用） */
export async function resetAgentStore(): Promise<void> {
  const db = dbPromise ? await dbPromise.catch(() => null) : null
  db?.close()
  dbPromise = null
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error ?? new Error('删除 agent IndexedDB 失败'))
    req.onblocked = () => resolve()
  })
}
