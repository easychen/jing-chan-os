import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { JPhoneStore } from '../lib/store.mjs'
import { createJPhoneHttpHandler } from '../lib/http.mjs'

/**
 * 起一个最小的 http 服务，只为验证 ServerChan「等待提醒」这条链路。
 * @param {(store: JPhoneStore) => Promise<void>} seed - 启动前写入配置
 */
async function startServer(seed) {
  const dir = await mkdtemp(join(tmpdir(), 'jphone-wait-'))
  const store = await JPhoneStore.open(dir)
  await seed(store)
  const pushes = []
  let pushOk = true
  const handler = createJPhoneHttpHandler({
    store,
    orchestrator: null,
    notifyFetchImpl: async (url, init) => {
      pushes.push({ url, body: init?.body })
      return {
        ok: pushOk,
        status: pushOk ? 200 : 502,
        json: async () => (pushOk ? { code: 0, data: { pushid: 'p1' } } : { code: 40001, message: 'bad key' }),
      }
    },
  })
  const server = http.createServer(async (req, res) => { await handler(req, res) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  return {
    store,
    pushes,
    baseUrl,
    setPushOk: (value) => { pushOk = value },
    async close() {
      server.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('等待提醒：默认关闭时 waiting 事件不推送（避免高频打扰）', async () => {
  const ctx = await startServer(async (store) => {
    await store.updateNotificationConfig({ sendKey: 'SCT123456abcdef', enabled: true })
  })
  try {
    const res = await (await fetch(`${ctx.baseUrl}/jphone/api/notify/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ eventType: 'waiting', title: '有审批等你拍板', desp: '「修构建」等待审批' }),
    })).json()

    assert.equal(res.skipped, true)
    assert.equal(res.reason, 'waiting_notifications_off')
    assert.equal(ctx.pushes.length, 0)
  } finally {
    await ctx.close()
  }
})

test('等待提醒：打开 notifyOnWaiting 后走同一条 ServerChan 链路', async () => {
  const ctx = await startServer(async (store) => {
    await store.updateNotificationConfig({ sendKey: 'SCT123456abcdef', enabled: true, notifyOnWaiting: true })
  })
  try {
    const res = await (await fetch(`${ctx.baseUrl}/jphone/api/notify/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ eventType: 'waiting', title: '有审批等你拍板', desp: '「修构建」等待审批' }),
    })).json()

    assert.equal(res.ok, true)
    assert.equal(ctx.pushes.length, 1)
    const body = String(ctx.pushes[0].body)
    assert.match(body, /title=/)
    // 中文会被 URL 编码，只验证载荷里确实带了标题内容
    assert.ok(body.includes(encodeURIComponent('有审批等你拍板').slice(0, 6)))

    // 推送失败时如实回报，不吞错
    ctx.setPushOk(false)
    const failed = await (await fetch(`${ctx.baseUrl}/jphone/api/notify/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ eventType: 'waiting', title: '再次提醒', desp: '同上' }),
    })).json()
    assert.equal(failed.ok, false)
  } finally {
    await ctx.close()
  }
})

test('等待配置可读写，且老数据读出来是「关」', async () => {
  const ctx = await startServer(async (store) => {
    await store.updateNotificationConfig({ sendKey: 'SCT123456abcdef', enabled: true })
    // 模拟老版本数据：没有 notifyOnWaiting 字段
    delete store.data.notifications.notifyOnWaiting
    await store.save()
  })
  try {
    const cfg = await (await fetch(`${ctx.baseUrl}/jphone/api/notify/config`)).json()
    assert.equal(cfg.notifyOnWaiting, false, '老数据必须按「关」处理')

    const saved = await (await fetch(`${ctx.baseUrl}/jphone/api/notify/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ notifyOnWaiting: true }),
    })).json()
    assert.equal(saved.notifyOnWaiting, true)
    assert.equal(ctx.store.getNotificationConfig().notifyOnWaiting, true)

    // 持久化：重新打开同一个目录应保留
    const reopened = await JPhoneStore.open(ctx.store.dir)
    assert.equal(reopened.getNotificationConfig().notifyOnWaiting, true)
  } finally {
    await ctx.close()
  }
})
