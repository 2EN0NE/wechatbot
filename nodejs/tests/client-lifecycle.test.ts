import { afterEach, describe, expect, it, vi } from 'vitest'
import { WeChatBot } from '../src/core/client.js'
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
