#!/usr/bin/env node
/**
 * 把 `lib/wait-watch.mjs`（唯一真相）内联进 `lib/client.js`。
 *
 * 为什么需要这层生成：DSH 的 Web 插件在浏览器里走 `window.__ModuleLoader__`
 * 的 CJS 工厂表，`require()` 只能命中平台种子模块或已注册的包工厂，
 * 读不到 Node 的 `fs`/相对路径。因此客户端那份逻辑只能是**同一份源码的副本**，
 * 由本脚本生成、由 `tests/wait-watch-sync.test.mjs` 看守，避免两份漂移。
 *
 * 用法：
 *   node scripts/sync-wait-watch.mjs           # 重写 client.js 里的生成区
 *   node scripts/sync-wait-watch.mjs --check   # 只校验，不写盘（测试用）
 */
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = join(ROOT, 'lib/wait-watch.mjs')
const TARGET = join(ROOT, 'lib/client.js')

const BEGIN = '    // >>> generated-from lib/wait-watch.mjs（由 scripts/sync-wait-watch.mjs 生成，勿手改）'
const END = '    // <<< generated-from lib/wait-watch.mjs'

/**
 * 把 ESM 源码改写成可内联进 CJS 工厂的片段：去掉 `export`，整体缩进一层。
 * @param {string} source - wait-watch.mjs 全文
 * @returns {string} 可直接放进 client.js 的代码块
 */
export function toInlineBlock(source) {
  const body = source
    // `export const X = ...` / `export function f` -> 去掉 export 关键字
    .replace(/^export (?=(?:const|function|class)\b)/gm, '')
    .trimEnd()
  const indented = body
    .split('\n')
    .map((line) => (line.trim() === '' ? '' : `    ${line}`))
    .join('\n')
  return `${BEGIN}\n${indented}\n${END}`
}

/**
 * 用新生成的块替换 `target` 里两条标记之间的内容。
 * @param {string} target - client.js 全文
 * @param {string} block - 新生效的块（含首尾标记行）
 * @returns {string}
 */
export function spliceBlock(target, block) {
  const begin = target.indexOf(BEGIN)
  const end = target.indexOf(END)
  if (begin < 0 || end < 0 || end < begin) {
    throw new Error('client.js 里找不到 wait-watch 生成区标记，先手工补上首尾两行')
  }
  return target.slice(0, begin) + block + target.slice(end + END.length)
}

async function main() {
  const check = process.argv.includes('--check')
  const [source, target] = await Promise.all([
    readFile(SOURCE, 'utf8'),
    readFile(TARGET, 'utf8'),
  ])
  const next = spliceBlock(target, toInlineBlock(source))
  if (next === target) {
    console.log('[sync-wait-watch] 已是最新')
    return
  }
  if (check) {
    console.error('[sync-wait-watch] client.js 的等待检测副本与 lib/wait-watch.mjs 不一致，请运行：node scripts/sync-wait-watch.mjs')
    process.exitCode = 1
    return
  }
  await writeFile(TARGET, next, 'utf8')
  console.log('[sync-wait-watch] 已更新 client.js')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main()
}
