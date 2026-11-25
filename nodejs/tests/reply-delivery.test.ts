/**
 * 回复发送链路的回归测试（只替换外部 HTTP）。
 *
 * 背景：2026-11-26 微信端出现「只能发不能收」——桥侧日志显示 `reply sent`，平台也回了
 * message_id，但手机上没收到。这类「平台收下却不投递」无法在单测里断言，但**能**锁住
 * 我们这侧两条会直接导致静默丢消息的不变量：
 *
 * 1. 回复必须用**最近一次 inbound 消息**里的 context_token 发送，而不是启动时从存储里
 *    加载的旧 token（旧 token 过期时平台照收不误、只是不投递，本地完全看不出来）。
 * 2. 平台回非 0 业务码时必须抛错，不能吞掉——否则桥会把失败当成功，用户看不到任何提示。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WeChatBot } from '../src/core/client.js'
import { STORAGE_KEYS } from '../src/storage/interface.js'

function fakeResponse(data: unknown) {
  return new Response(JSON.stringify(data))
}

/** 外部 HTTP 全替换：getupdates 每轮返回一条新消息，sendmessage 记录请求体。 */
function stubTransport(replies: string[], sendResponse: unknown = { message_id: 42, ret: 0 }) {
  const sends: Array<Record<string, unknown>> = []
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const endpoint = new URL(url).pathname
    if (endpoint.endsWith('/sendmessage')) {
      sends.push(JSON.parse(String(init.body)))
      return fakeResponse(sendResponse)
    }
    if (endpoint.endsWith('/getupdates')) {
      const next = replies.shift()
      if (next) {
        return fakeResponse({ msgs: [wireMessage(next)] })
      }
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    }
    return fakeResponse({})
  })
  vi.stubGlobal('fetch', fetch)
  return { sends }
}

function wireMessage(text: string) {
  return {
    message_type: 1,
    from_user_id: 'owner',
    client_id: `inbound-${text}`,
    create_time_ms: Date.now(),
    context_token: `token-${text}`,
    item_list: [{ type: 1, text_item: { text } }],
  }
}

async function makeBot(storedTokens: Record<string, string> = { owner: 'token-stale' }) {
  const bot = new WeChatBot({ storage: 'memory', logLevel: 'silent' })
  await bot.storage.set(STORAGE_KEYS.CREDENTIALS, {
    token: 'bot-token',
    accountId: 'acct',
    userId: 'owner',
    baseUrl: 'https://example.test',
  })
  await bot.storage.set(STORAGE_KEYS.CONTEXT_TOKENS, storedTokens)
  await bot.login()
  return bot
}

afterEach(() => vi.unstubAllGlobals())

describe('回复发送链路（外部 HTTP 替换）', () => {
  it('回复打到 /ilink/bot/sendmessage，且用最近一次 inbound 的 context_token', async () => {
    const { sends } = stubTransport(['你好'])
    const bot = await makeBot({ owner: 'token-stale' })
    const replied = new Promise<void>((resolve) => {
      bot.onMessage(async (msg) => {
        await bot.reply(msg, '收到')
        resolve()
      })
    })
    const running = bot.start()
    try {
      await replied
    } finally {
      bot.stop()
      await running
    }

    expect(sends).toHaveLength(1)
    const payload = sends[0] as {
      msg: { to_user_id: string; context_token: string; item_list: Array<{ text_item: { text: string } }> }
    }
    expect(payload.msg.to_user_id).toBe('owner')
    // 关键不变量：用新 token，不是存储里的 token-stale（旧 token 平台照收但不投递）
    expect(payload.msg.context_token).toBe('token-你好')
    expect(payload.msg.item_list[0].text_item.text).toBe('收到')
  })

  it('平台回业务错误码时 reply 抛错，不静默当成功', async () => {
    stubTransport(['你好'], { ret: 100, errmsg: 'blocked' })
    const bot = await makeBot()
    const failed = new Promise<unknown>((resolve) => {
      bot.onMessage(async (msg) => {
        try {
          await bot.reply(msg, '收到')
          resolve(undefined)
        } catch (error) {
          resolve(error)
        }
      })
    })
    const running = bot.start()
    let error: unknown
    try {
      error = await failed
    } finally {
      bot.stop()
      await running
    }

    expect(error).toBeInstanceOf(Error)
    expect(String((error as Error).message)).toContain('blocked')
  })
})
