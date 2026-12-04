import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(PLUGIN_ROOT, '..', '..')

/**
 * 桌宠素材解析顺序必须与 lib/index.js 的 characterAssetsDir 保持一致：
 * 插件目录内 assets/character 优先，开发仓库则回落到仓库根 assets/character。
 */
function resolveCharacterDir() {
  const inPlugin = join(PLUGIN_ROOT, 'assets', 'character')
  if (existsSync(inPlugin)) return inPlugin
  return join(REPO_ROOT, 'assets', 'character')
}

test('client.js 引用的每一张桌宠精灵图都真实存在', async () => {
  const src = await readFile(join(PLUGIN_ROOT, 'lib', 'client.js'), 'utf8')
  const characterDir = resolveCharacterDir()

  // 只取 SPRITES 表里的 sprites/xxx.png 引用
  const refs = [...src.matchAll(/\/jphone\/assets\/character\/(sprites\/[A-Za-z0-9_\-]+\.png)/g)].map((m) => m[1])
  assert.ok(refs.length > 0, 'client.js 里应至少引用一张精灵图')

  const unique = [...new Set(refs)]
  const missing = unique.filter((rel) => !existsSync(join(characterDir, rel)))
  assert.deepEqual(
    missing,
    [],
    `以下精灵图在 ${characterDir} 下不存在，桌宠会渲染成透明的空框（只剩气泡）：\n${missing.join('\n')}`,
  )
})
