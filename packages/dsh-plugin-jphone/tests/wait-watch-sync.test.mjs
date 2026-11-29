import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { toInlineBlock, spliceBlock } from '../scripts/sync-wait-watch.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

test('client.js 内联的等待检测逻辑与 lib/wait-watch.mjs 完全一致（防漂移）', async () => {
  const [source, target] = await Promise.all([
    readFile(join(ROOT, 'lib/wait-watch.mjs'), 'utf8'),
    readFile(join(ROOT, 'lib/client.js'), 'utf8'),
  ])
  const expected = spliceBlock(target, toInlineBlock(source))
  assert.equal(
    target,
    expected,
    'client.js 的生成区过期了，运行 `node scripts/sync-wait-watch.mjs` 同步',
  )
})

test('client.js 内联块能通过语法检查且导出的函数都在作用域内', async () => {
  const [source, target] = await Promise.all([
    readFile(join(ROOT, 'lib/wait-watch.mjs'), 'utf8'),
    readFile(join(ROOT, 'lib/client.js'), 'utf8'),
  ])
  const block = toInlineBlock(source)
  // 生成区不得残留 ESM 语法，否则浏览器工厂会语法报错
  assert.doesNotMatch(block, /^export /m)
  assert.doesNotMatch(block, /^import /m)
  assert.match(target, /function collectWaiting/)
  assert.match(target, /function buildDesktopNotification/)
})
