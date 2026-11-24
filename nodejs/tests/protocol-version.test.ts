import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DEFAULT_BOT_AGENT } from '../src/protocol/bot-agent.js'
import { buildCommonHeaders } from '../src/protocol/headers.js'
import { CHANNEL_VERSION, ILINK_PROTOCOL_CLIENT_VERSION } from '../src/protocol/types.js'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')

// ADR-0001：协议客户端自称与包版本解耦。断言的目的不是锁死数字，而是防止有人把它
// 改回「读 package.json」——那时包版本一抬，wire 上的自称就跟着漂。
describe('协议客户端自称不随包版本漂移（ADR-0001）', () => {
  it('自称取自独立常量，header 与 bot_agent 都由它推导', () => {
    expect(CHANNEL_VERSION).toBe(ILINK_PROTOCOL_CLIENT_VERSION)
    // 0.1.0 → 0x00 01 00 = 256
    expect(buildCommonHeaders()['iLink-App-ClientVersion']).toBe('256')
    expect(DEFAULT_BOT_AGENT).toBe(`WeChatBot/${ILINK_PROTOCOL_CLIENT_VERSION}`)
  })

  it('协议层源码不再从文件系统读版本（架构不变量）', () => {
    for (const file of ['protocol/types.ts', 'protocol/headers.ts', 'protocol/bot-agent.ts']) {
      const source = readFileSync(join(SRC, file), 'utf-8')
      // 真正的判据是「不读文件系统」：注释里提到 package.json 是允许的。
      expect(source, `${file} 不得 import node:fs 去读包版本`).not.toMatch(/from 'node:fs'/)
      expect(source, `${file} 不得用 pkg.version 推导协议自称`).not.toMatch(/pkg\.version/)
    }
  })
})
