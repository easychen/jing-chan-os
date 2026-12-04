#!/usr/bin/env node
/**
 * npm prepack 钩子：确保发布包里带上桌宠角色素材 `assets/character`。
 *
 * 背景（v0.1.5 事故）：角色贴图的唯一真相是仓库根 `assets/character/`。
 * v0.1.5 直接从 `packages/jphone-plugin` 执行 npm publish，漏了同步这一步，
 * 导致包内没有 `assets/character`，桌宠精灵图全部 404 ——
 * 用户只能看到气泡、看不到小人（虚拟手机走 web-dist 里的 Flutter 构建产物，所以一切正常）。
 *
 * 本脚本兼容两种目录布局：
 *   A. 开发仓库 (jing-phone)：素材在 <repo>/assets/character，插件目录里没有
 *      -> 拷贝进插件目录，并写标记文件，让 postpack 事后清理。
 *   B. 发布仓库 (jing-chan-os)：sync 脚本已把素材放进插件自己的 assets/character 且受 git 跟踪
 *      -> 只做完整性校验，不拷贝、不标记、绝不在 postpack 删除别人的受控文件。
 *
 * 无论哪种布局，只要关键素材缺失就直接 fail，绝不允许再发出缺图的包。
 */
import { cp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(PLUGIN_ROOT, '..', '..')
const SOURCE = join(REPO_ROOT, 'assets', 'character')
const TARGET = join(PLUGIN_ROOT, 'assets', 'character')
const MARKER = join(PLUGIN_ROOT, '.character-assets-staged')

/** 打包必须存在的关键素材：任意一张缺失都说明素材不全。 */
const REQUIRED = [
  'avatar_neutral.png',
  'pet_idle.png',
  'wallpaper_default.jpg',
  'sprites/sprite_idle.png',
  'sprites/sprite_happy.png',
  'sprites/sprite_idle_sway.png',
  'sprites/sprite_walk_down.png',
  'xiaojing/character.json',
]

function missingFrom(dir) {
  return REQUIRED.filter((rel) => !existsSync(join(dir, rel)))
}

function fail(header, missing) {
  console.error(`[jphone:character] ${header}`)
  for (const rel of missing) console.error(`  - assets/character/${rel}`)
  console.error('[jphone:character] 角色素材缺失，拒绝打包（缺图的包会让桌宠只剩气泡）。')
  process.exit(1)
}

async function main() {
  // 布局 B：插件目录里已经有完整素材（发布仓库由 sync 脚本放好，且受 git 跟踪）
  const missingTarget = missingFrom(TARGET)
  if (missingTarget.length === 0) {
    console.log('[jphone:character] 插件目录内素材已完整，直接打包（不拷贝、不清理）')
    return
  }

  // 布局 A：从开发仓库根同步一份进来
  if (!existsSync(SOURCE)) {
    fail(
      `插件目录内素材不完整，且仓库根素材源不存在（${SOURCE}）。缺的：`,
      missingTarget,
    )
  }

  await rm(TARGET, { recursive: true, force: true })
  await cp(SOURCE, TARGET, { recursive: true })

  const missingAfter = missingFrom(TARGET)
  if (missingAfter.length > 0) fail('暂存后仍缺少关键素材：', missingAfter)

  // 只有「我们自己拷进来的」才允许 postpack 删除
  await writeFile(MARKER, 'staged by prepare-character-assets.mjs\n', 'utf8')
  console.log(`[jphone:character] 已暂存角色素材 ${SOURCE} -> assets/character`)
}

await main()
