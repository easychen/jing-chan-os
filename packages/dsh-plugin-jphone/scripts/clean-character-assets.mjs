#!/usr/bin/env node
/**
 * npm postpack 钩子：只在 prepack「确实拷贝过素材」时清理临时目录。
 *
 * 靠 `.character-assets-staged` 标记判断来源：
 *   - 开发仓库 (jing-phone)：prepack 从仓库根拷入 -> 打完包清理掉，别让工作区里出现一份假真相。
 *   - 发布仓库 (jing-chan-os)：素材本身受 git 跟踪 -> 绝不能删，否则会把仓库文件删掉。
 */
import { readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET = join(PLUGIN_ROOT, 'assets', 'character')
const MARKER = join(PLUGIN_ROOT, '.character-assets-staged')

async function main() {
  if (!existsSync(MARKER)) {
    // 素材来自仓库自身（发布仓库），保持原样
    return
  }
  try {
    await readFile(MARKER, 'utf8')
  } catch {
    return
  }
  await rm(TARGET, { recursive: true, force: true })
  await rm(MARKER, { force: true })
  console.log('[jphone:character] 已清理打包用的临时素材 assets/character')
}

await main()
