import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'))

// 本仓不向 registry 发布（ADR-0001）。git 安装用入库的 dist；本地安装 SDK 开发依赖时，
// prepare 则从同仓源码重建，避免开发者继续用上次构建的产物。
describe('安装期构建契约（ADR-0001）', () => {
  it('prepare 钩子存在，且指向真实的构建脚本', () => {
    expect(pkg.scripts?.prepare).toContain('prepare-build.mjs')
    expect(existsSync(join(ROOT, 'scripts', 'prepare-build.mjs'))).toBe(true)
  })

  it('private 标明本包不对外发布', () => {
    expect(pkg.private).toBe(true)
  })

  it('exports 指向 prepare 构建出的 dist', () => {
    expect(pkg.exports['.']).toBe('./dist/index.js')
  })
})