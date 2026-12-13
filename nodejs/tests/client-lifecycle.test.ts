import { afterEach, describe, expect, it, vi } from 'vitest'
import { WeChatBot } from '../src/core/client.js'
import { NoContextError } from '../src/core/errors.js'
import { STORAGE_KEYS } from '../src/storage/interface.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function fakeResponse(data: unknown) {
  return new Response(JSON.stringify(data))
}

async function makeBot() {
  const bot = new WeChatBot({ storage: 'memory', logLevel: 'silent' })
  await bot.storage.set(STORAGE_KEYS.CREDENTIALS, {
    token: 'old-token', accountId: 'acct', userId: 'owner', baseUrl: 'https://example.test',
  })
  await bot.login()
  return bot
}

afterEach(() => vi.unstubAllGlobals())

describe('真实 SDK 生命周期，替换外部 HTTP', () => {
  it('同一 SDK 批次只发一对边界，直到最后一个 handler 完成', async () => {
    const bot = await makeBot()
    const paused = deferred()
    const delivered = deferred()
    const events: string[] = []
    const fetch = vi.fn().mockResolvedValue(fakeResponse({}))
    fetch.mockImplementation(async (url: string, { signal }: RequestInit) => {
      if (!url.endsWith('/getupdates')) return fakeResponse({})
      if (events.length === 0) return fakeResponse({ msgs: [1, 2].map((i) => ({
        message_type: 1, from_user_id: 'owner', client_id: `packet-${i}`, create_time_ms: Date.now(),
        item_list: [{ type: 1, text_item: { text: String(i) } }],
      })) })
      return new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    vi.stubGlobal('fetch', fetch)
    bot.on('batch:start', () => { events.push('start') })
    bot.on('batch:end', () => { events.push('end'); bot.stop() })
    bot.onMessage(async (msg) => {
      events.push(msg.text)
      if (msg.text === '1') { delivered.resolve(); await paused.promise }
    })
    const running = bot.start()
    try {
      await delivered.promise
      expect(events).toEqual(['start', '1'])
      paused.resolve()
      await running
      expect(events).toEqual(['start', '1', '2', 'end'])
    } finally {
      paused.resolve()
      bot.stop()
      await running
    }
  })

  it('停止轮询后仍等待在途 cursor 写入收尾', async () => {
    const bot = await makeBot()
    const writing = deferred()
    const release = deferred()
    const set = bot.storage.set.bind(bot.storage)
    vi.spyOn(bot.storage, 'set').mockImplementation(async (key, value) => {
      if (key === STORAGE_KEYS.CURSOR) { writing.resolve(); await release.promise }
      return set(key, value)
    })
    let polls = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, { signal }: RequestInit) => {
      if (!url.endsWith('/getupdates')) return fakeResponse({})
      if (++polls === 1) return fakeResponse({ get_updates_buf: 'cursor' })
      return new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }))
    const stopped = vi.fn()
    const running = bot.start().then(stopped)
    try {
      await writing.promise
      bot.stop()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(stopped).not.toHaveBeenCalled()
      expect(await bot.storage.get(STORAGE_KEYS.CURSOR)).toBeUndefined()
    } finally {
      bot.stop()
      release.resolve()
      await running
    }
    expect(await bot.storage.get(STORAGE_KEYS.CURSOR)).toBe('cursor')
  })

  it('重登完成后使用新凭证和空游标拉取，并先发出 restored', async () => {
    const bot = await makeBot()
    await bot.storage.set(STORAGE_KEYS.CURSOR, 'old-cursor')
    const requests: Array<{ token: string | null; cursor: string }> = []
    bot.on('session:restored', () => { requests.push({ token: 'restored', cursor: '' }) })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes('/get_bot_qrcode')) return fakeResponse({ qrcode: 'qr', qrcode_img_content: 'qr' })
      if (url.includes('/get_qrcode_status')) return fakeResponse({ status: 'confirmed', bot_token: 'new-token', ilink_bot_id: 'acct', ilink_user_id: 'owner' })
      if (url.endsWith('/getupdates')) {
        requests.push({ token: new Headers(init.headers).get('Authorization'), cursor: JSON.parse(String(init.body)).get_updates_buf })
        if (requests.length === 1) return fakeResponse({ errcode: -14 })
        bot.stop()
      }
      return fakeResponse({})
    }))
    await bot.start()
    expect(requests).toEqual([
      { token: 'Bearer old-token', cursor: 'old-cursor' },
      { token: 'restored', cursor: '' },
      { token: 'Bearer new-token', cursor: '' },
    ])
  })

  it('关停取消会话重登并等待取消请求实际退出', async () => {
    const bot = await makeBot()
    const qrStarted = deferred()
    const releaseQr = deferred()
    let qrSignal: AbortSignal | null | undefined
    vi.stubGlobal('fetch', vi.fn(async (url: string, { signal }: RequestInit) => {
      if (url.includes('/get_bot_qrcode')) {
        qrSignal = signal
        qrStarted.resolve()
        await releaseQr.promise
        return fakeResponse({ qrcode: 'qr', qrcode_img_content: 'qr' })
      }
      if (url.includes('/get_qrcode_status')) {
        return fakeResponse({ status: 'confirmed', bot_token: 'new-token', ilink_bot_id: 'acct', ilink_user_id: 'owner' })
      }
      if (url.endsWith('/getupdates')) return fakeResponse({ errcode: -14 })
      return fakeResponse({})
    }))
    const running = bot.start()
    const stopped = vi.fn()
    void running.then(stopped)
    try {
      await qrStarted.promise
      bot.stop()
      expect(qrSignal?.aborted).toBe(true)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(stopped).not.toHaveBeenCalled()
      releaseQr.resolve()
      await running
      expect(await bot.storage.get(STORAGE_KEYS.CREDENTIALS)).toBeUndefined()
      expect(await bot.storage.get(STORAGE_KEYS.CURSOR)).toBeUndefined()
    } finally {
      releaseQr.resolve()
      bot.stop()
      await running
    }
  })
})

describe('主动推送 send() 的真实链路（桥的未送达推送依赖它）', () => {
  it('用缓存的 context_token 发出 sendmessage：正文与 token 都进请求体', async () => {
    const bot = new WeChatBot({ storage: 'memory', logLevel: 'silent' })
    await bot.storage.set(STORAGE_KEYS.CREDENTIALS, {
      token: 'auth-token', accountId: 'acct', userId: 'owner', baseUrl: 'https://example.test',
    })
    await bot.storage.set(STORAGE_KEYS.CONTEXT_TOKENS, { peer: 'ctx-token' })
    await bot.login()

    const posted: any[] = []
    const polling = deferred()
    let polls = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/ilink/bot/sendmessage')) {
        posted.push(JSON.parse(String(init.body)))
        return fakeResponse({ ret: 0 })
      }
      if (url.endsWith('/getupdates')) {
        if (++polls > 1) {
          return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }))
        }
        polling.resolve()
        return fakeResponse({ msgs: [] })
      }
      return fakeResponse({})
    }))

    const running = bot.start()
    try {
      // 首轮 getupdates 发出时，runPolling 里的 contextStore.load() 已经完成了。
      await polling.promise
      await bot.send('peer', 'hello push')
    } finally {
      bot.stop()
      await running
    }

    expect(posted).toHaveLength(1)
    expect(posted[0].msg).toMatchObject({ to_user_id: 'peer', context_token: 'ctx-token' })
    expect(posted[0].msg.item_list[0].text_item.text).toBe('hello push')
  })
});

describe('主动推送 send() 的上下文契约（桥的未送达推送依赖它）', () => {
  it('没有缓存 context_token 时抛 NoContextError，而不是别的错', async () => {
    const bot = new WeChatBot({ storage: 'memory', logLevel: 'silent' })
    await expect(bot.send('user-1', 'hello')).rejects.toBeInstanceOf(NoContextError)
  })

  it('send 只读进程内缓存：storage 里有 token 但没 start() 载入过 → 仍然抛 NoContextError', async () => {
    // 桥的 UAT 手册靠这个契约制造「推送失败」：把 context_tokens.json 改名后必须让进程重新载入，
    // 否则缓存里那份 token 照样能用。这里是把那个前提钉死。
    const bot = new WeChatBot({ storage: 'memory', logLevel: 'silent' })
    await bot.storage.set(STORAGE_KEYS.CONTEXT_TOKENS, { 'user-1': 'tok-from-disk' })
    await expect(bot.send('user-1', 'hello')).rejects.toBeInstanceOf(NoContextError)
  })
})
