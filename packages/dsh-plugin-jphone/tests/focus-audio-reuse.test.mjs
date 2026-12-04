import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { JING_FOCUS_MINIAPP_HTML } from '../lib/focus-miniapp.mjs'

// 真正的源头是 Flutter 的 app/web/index.html（git 跟踪）；packages/jphone-plugin/web-dist/
// 是 scripts/build-web.sh 的构建产物、被 .gitignore 忽略，且构建时会先 rm -rf 再生成。
// 因此修复必须落在 app/web/index.html。
//
// 但发布仓库（jing-chan-os）只同步 packages/jphone-plugin/，没有 app/ 目录，
// 那里只存在构建好的 web-dist。为让本测试两边都能跑，按以下优先级取文件：
//   1) app/web/index.html —— 源仓库里校验「源头是否被正确修复」
//   2) web-dist/index.html —— 发布仓库里校验「构建产物是否带上了修复」
const APP_WEB_INDEX = fileURLToPath(new URL('../../../app/web/index.html', import.meta.url))
const WEB_DIST_INDEX = fileURLToPath(new URL('../web-dist/index.html', import.meta.url))

const ENGINE_HTML_PATH = existsSync(APP_WEB_INDEX) ? APP_WEB_INDEX : WEB_DIST_INDEX
const ENGINE_HTML = readFileSync(ENGINE_HTML_PATH, 'utf8')

/**
 * v0.1.7 回归：Lo-fi 播放内存持续增长。
 *
 * 根因是 playBgTrack() 每切一首歌就 new Audio()，旧元素只 pause() + src=''
 * 后直接丢引用。WebKit 不保证及时归还 HTMLAudioElement 的解码缓冲与 pipeline，
 * 叠加 onended 递归闭包持续钉住旧对象图，于是内存只增不减
 * （实测约 11MB/分钟，停止播放也不回落，只有重启 DSH 才清零）。
 *
 * 白噪音路径 setBgNoise() 一直是「先查已有元素再复用」，所以只有专辑播放会漏。
 * 下面的断言锁定「复用单个 <audio>」这一约束，防止有人改回每首新建。
 */
test('Lo-Fi 播放器必须复用单个 <audio>，不得每切一首歌就 new Audio()', () => {
  const html = ENGINE_HTML

  // 核心回归：旧写法必须彻底消失
  assert.doesNotMatch(
    html,
    /new Audio\(\s*clean\.url\s*\)/,
    'playBgTrack 不得再对每首曲目 new Audio(clean.url)——那正是内存泄漏的根因',
  )

  // 必须存在「复用同一个元素」的机制
  assert.match(
    html,
    /function ensureBgTrackEl\s*\(/,
    '必须有 ensureBgTrackEl()：全程只构造一个 <audio> 并返回它',
  )
  assert.match(
    html,
    /function loadBgTrackUrl\s*\(/,
    '必须有 loadBgTrackUrl()：切歌只换 src + load()，而不是换元素',
  )

  // 换源后必须显式 load()，否则内核可能不会丢弃上一首的解码缓冲
  assert.match(
    html,
    /a\.src\s*=\s*url[\s\S]{0,200}?a\.load\s*\(\s*\)/,
    'loadBgTrackUrl 换完 src 必须显式调用 load()，逼内核丢弃上一首缓冲',
  )

  // ended 必须是稳定引用，不能是每次切歌新建、捕获旧元素的闭包
  assert.match(
    html,
    /addEventListener\(\s*['"]ended['"]\s*,\s*onBgTrackEnded\s*\)/,
    'ended 必须绑定稳定的具名处理器 onBgTrackEnded，切断递归闭包链',
  )
  assert.match(
    html,
    /function onBgTrackEnded\s*\(/,
    '必须有具名的 onBgTrackEnded()，而不是内联箭头闭包',
  )
  assert.doesNotMatch(
    html,
    /a\.onended\s*=\s*\(\s*\)\s*=>/,
    '不得再用 a.onended = () => {...} 的闭包写法',
  )

  // 停止播放要真正卸载音源，而不是把元素引用丢掉就完事
  assert.match(
    html,
    /function releaseAudioEl\s*\(/,
    '必须有 releaseAudioEl()：pause + 去 src + load，让内核尽快丢弃缓冲',
  )

  // 诊断字段：切歌全程应恒为 1
  assert.match(
    html,
    /trackElements\s*:\s*bgTrackCreated/,
    '_debug() 必须暴露 trackElements，便于线上自查是否又退化成多次 new Audio',
  )
})

test('Lo-Fi 播放器：复用机制的行为语义（桩化验证）', () => {
  const html = ENGINE_HTML

  // 抽取引擎相关函数源码，在桩化环境里跑，确认元素只创建一次
  const start = html.indexOf('function ensureBgTrackEl')
  const end = html.indexOf('window.__jphoneMedia = {')
  assert.ok(start > 0 && end > start, '未能从 web-dist/index.html 中定位音频引擎代码段')

  const engine = html.slice(start, end)

  let constructed = 0
  class FakeAudio {
    constructor() {
      constructed += 1
      this._listeners = {}
      this.paused = true
      this.src = ''
      this.currentTime = 0
      this.volume = 1
      this.loop = false
    }
    addEventListener(ev, fn) { (this._listeners[ev] ||= []).push(fn) }
    removeAttribute() { this.src = '' }
    load() {}
    play() { this.paused = false; return Promise.resolve() }
    pause() { this.paused = true }
    emit(ev) { (this._listeners[ev] || []).forEach((fn) => fn()) }
  }

  const harness = `
    const QUEUE = [
      { id: 'a', title: 'A', url: '/a.mp3' },
      { id: 'b', title: 'B', url: '/b.mp3' },
      { id: 'c', title: 'C', url: '/c.mp3' },
    ];
    let bgQueue = QUEUE.slice();
    let bgPlayMode = 'order';
    let bgTrackEl = null;
    let bgTrackUrl = '';
    let bgTrackCreated = 0;
    let bgTrackMeta = null;
    const bgNoises = new Map();
    let bgPlaying = false;
    let bgSceneName = '';
    function emitMedia() {}
    function safePlayAudio(el) { try { el.play(); } catch (_) {} }
    function normalizeTrackMeta(meta) {
      if (!meta || !meta.url) return null;
      return {
        id: meta.id || '', title: meta.title || 'Lo-Fi', subtitle: meta.subtitle || '',
        url: meta.url, coverUrl: meta.coverUrl || '', albumId: meta.albumId || '', albumName: meta.albumName || '',
      };
    }
    function pickAdjacentTrack(delta) {
      const curId = bgTrackMeta ? bgTrackMeta.id : '';
      const idx = bgQueue.findIndex((t) => t.id === curId);
      return bgQueue[(idx + delta + bgQueue.length) % bgQueue.length];
    }
    ${engine}
    globalThis.__engine = {
      playBgTrack, stopBgAll,
      created: () => bgTrackCreated,
      currentEl: () => bgTrackEl,
      currentUrl: () => bgTrackUrl,
    };
  `
  new Function('Audio', harness)(FakeAudio)
  const engineApi = globalThis.__engine

  // 连续切歌 6 次
  const queue = [
    { id: 'a', title: 'A', url: '/a.mp3' },
    { id: 'b', title: 'B', url: '/b.mp3' },
    { id: 'c', title: 'C', url: '/c.mp3' },
  ]
  for (let i = 0; i < 6; i += 1) engineApi.playBgTrack(queue[i % 3])

  assert.equal(
    constructed,
    1,
    `连续切歌 6 次只应构造 1 个 <audio>，实际构造了 ${constructed} 个——说明又退回了每首新建`,
  )
  assert.equal(engineApi.created(), 1, 'bgTrackCreated 计数应与实际构造次数一致')

  // 换源后确实切换了 url（6 次循环 i=0..5，最后一次是 queue[2]）
  assert.equal(engineApi.currentUrl(), '/c.mp3', '最后一次切歌后应装载对应曲目地址')

  // 全部停止再播，仍然复用同一元素
  engineApi.stopBgAll()
  const elBefore = engineApi.currentEl()
  engineApi.playBgTrack(queue[1])
  assert.equal(constructed, 1, '停止后重新播放不应再构造新元素')
  assert.equal(engineApi.currentEl(), elBefore, '停止后重新播放应复用同一个 <audio> 实例')
  assert.equal(engineApi.currentUrl(), '/b.mp3', '重新播放应装载新曲目地址')
  delete globalThis.__engine
})

test('Focus Mini-App 本地回退播放器同样复用 <audio>，并补上宿主退订', () => {
  const html = JING_FOCUS_MINIAPP_HTML

  // 本地回退路径（宿主不支持 window.jing.audio 时）曾是同样的每首 new Audio
  assert.doesNotMatch(
    html,
    /localLofi\s*=\s*new Audio\(\s*payload\.url\s*\)/,
    '本地回退播放器不得每首 new Audio(payload.url)',
  )
  assert.match(
    html,
    /function onLocalLofiEnded\s*\(/,
    '本地回退播放器必须有稳定的 onLocalLofiEnded 处理器',
  )
  assert.match(
    html,
    /localLofi\.addEventListener\(\s*['"]ended['"]\s*,\s*onLocalLofiEnded\s*\)/,
    'ended 必须绑定稳定的 onLocalLofiEnded，避免每首生成捕获旧元素的闭包',
  )

  // 订阅必须留得住退订句柄，否则每次进出专注页都会往宿主多挂一个捕获本页 DOM 的闭包
  assert.match(
    html,
    /const unsubAudio\s*=\s*hostAudio\.subscribe\s*\(/,
    'hostAudio.subscribe() 的返回值必须存下来用于退订',
  )
  assert.match(
    html,
    /beforeunload[\s\S]{0,120}?unsubAudio\s*\(\s*\)/,
    '页面卸载时必须调用 unsubAudio()，否则监听器与整份 DOM 对象图都回收不了',
  )
})
