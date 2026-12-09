import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { JPhoneStore } from '../lib/store.mjs'
import { JPhoneOrchestrator } from '../lib/orchestrator.mjs'
import { createJPhoneHttpHandler } from '../lib/http.mjs'

async function withServer({ requireToken = false, dsh, dshPending = null } = {}, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'jphone-dsh-routes-'))
  const store = await JPhoneStore.open(dir)
  const orch = new JPhoneOrchestrator({
    store,
    workspaceDir: join(dir, 'workspace'),
    skillsDir: null,
  })
  const handler = createJPhoneHttpHandler({
    store,
    orchestrator: orch,
    dsh,
    dshPending,
    webDistDir: join(dir, 'empty-web-dist'),
    characterAssetsDir: join(dir, 'empty-char'),
    requireToken,
  })
  const server = http.createServer((req, res) => handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await fn({ base: `http://127.0.0.1:${port}`, store })
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
}

function makeFakeDsh() {
  return {
    available: true,
    async listWorkspaces() {
      return [{ id: 'ws-a', title: 'Alpha', path: '/tmp/alpha', status: 'ok', sessionCount: 1 }]
    },
    async listSessions({ workspaceId }) {
      if (workspaceId !== 'ws-a') throw new Error(`workspace not found: ${workspaceId}`)
      return {
        workspaceId: 'ws-a',
        title: 'Alpha',
        path: '/tmp/alpha',
        sessions: [{ sessionId: 's1', title: '修复分页', updatedAt: 1, running: false, blank: false, cwd: '/tmp/alpha' }],
      }
    },
    async readSession({ sessionId, limit }) {
      if (sessionId !== 's1') throw new Error(`session not found: ${sessionId}`)
      return {
        sessionId: 's1',
        title: '修复分页',
        cwd: '/tmp/alpha',
        workspaceId: 'ws-a',
        live: false,
        messages: [{ id: 'm1', role: 'user', text: '修一下', seq: 1, time: 1 }],
        hasMore: false,
        nextBefore: 1,
        limit,
      }
    },
    async listPermissionPresets() {
      return { options: [{ value: 'auto', name: '自动审核' }], defaultOptions: [], defaultPreset: 'auto' }
    },
    async promptSession({ sessionId, text }) {
      if (sessionId !== 's1') throw new Error('not found')
      return { ok: true, sessionId, text }
    },
    async cancelSession() { return { ok: true } },
    async createSession({ workspaceId }) { return { sessionId: 's-new', workspaceId, permission: 'auto' } },
  }
}

test('dsh routes expose workspaces, sessions, messages and presets', async () => {
  await withServer({ dsh: makeFakeDsh() }, async ({ base }) => {
    const workspaces = await (await fetch(`${base}/jphone/api/dsh/workspaces`)).json()
    assert.equal(workspaces.ok, true)
    assert.equal(workspaces.workspaces[0].id, 'ws-a')

    const sessions = await (await fetch(`${base}/jphone/api/dsh/sessions?workspaceId=ws-a`)).json()
    assert.equal(sessions.ok, true)
    assert.equal(sessions.sessions[0].title, '修复分页')

    const session = await (await fetch(`${base}/jphone/api/dsh/session?sessionId=s1&limit=20`)).json()
    assert.equal(session.ok, true)
    assert.equal(session.session.messages[0].text, '修一下')

    const presets = await (await fetch(`${base}/jphone/api/dsh/presets`)).json()
    assert.equal(presets.ok, true)
    assert.equal(presets.presets.options[0].value, 'auto')
  })
})

test('dsh routes validate input and surface missing services', async () => {
  await withServer({ dsh: makeFakeDsh() }, async ({ base }) => {
    const missingSession = await fetch(`${base}/jphone/api/dsh/session`)
    assert.equal(missingSession.status, 400)
    const badWorkspace = await fetch(`${base}/jphone/api/dsh/sessions?workspaceId=nope`)
    assert.equal(badWorkspace.status, 404)
  })

  await withServer({ dsh: null }, async ({ base }) => {
    const res = await fetch(`${base}/jphone/api/dsh/workspaces`)
    assert.equal(res.status, 503)
  })
})

test('dsh routes require the pairing token on the mobile bridge', async () => {
  await withServer({ dsh: makeFakeDsh(), requireToken: true }, async ({ base, store }) => {
    const denied = await fetch(`${base}/jphone/api/dsh/workspaces`)
    assert.equal(denied.status, 401)
    const ok = await fetch(`${base}/jphone/api/dsh/workspaces`, {
      headers: { authorization: `Bearer ${store.data.pairingToken}` },
    })
    assert.equal(ok.status, 200)
  })
})

test('dsh prompt/cancel/create routes are authenticated writes', async () => {
  await withServer({ dsh: makeFakeDsh(), requireToken: true }, async ({ base, store }) => {
    const headers = { authorization: `Bearer ${store.data.pairingToken}`, 'content-type': 'application/json' }
    const prompt = await (await fetch(`${base}/jphone/api/dsh/session/prompt`, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 's1', text: '继续' }),
    })).json()
    assert.equal(prompt.ok, true)
    assert.equal(prompt.result.text, '继续')

    const cancel = await (await fetch(`${base}/jphone/api/dsh/session/cancel`, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 's1' }),
    })).json()
    assert.equal(cancel.ok, true)

    const created = await (await fetch(`${base}/jphone/api/dsh/session/create`, {
      method: 'POST', headers, body: JSON.stringify({ workspaceId: 'ws-a' }),
    })).json()
    assert.equal(created.ok, true)
    assert.equal(created.result.sessionId, 's-new')
  })
})


test('dsh settings, workers, adopt and audit routes persist through the store', async () => {
  await withServer({ dsh: makeFakeDsh() }, async ({ base, store }) => {
    const settings = await (await fetch(`${base}/jphone/api/dsh/settings`)).json()
    assert.equal(settings.settings.defaultPermission, 'auto')
    const updated = await (await fetch(`${base}/jphone/api/dsh/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ defaultPermission: 'workspace-write', approvalsOnPhone: false }),
    })).json()
    assert.equal(updated.settings.defaultPermission, 'workspace-write')
    assert.equal(store.getDshSettings().approvalsOnPhone, false)

    const adopted = await (await fetch(`${base}/jphone/api/dsh/adopt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', mode: 'manual' }),
    })).json()
    assert.equal(adopted.ok, true)
    assert.equal(adopted.worker.sessionId, 's1')
    assert.equal(adopted.worker.mode, 'manual')
    assert.equal(store.isDshSessionBound('s1'), true)

    const workers = await (await fetch(`${base}/jphone/api/dsh/workers`)).json()
    assert.equal(workers.workers.length, 1)

    const unfollowed = await (await fetch(`${base}/jphone/api/dsh/unfollow`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1' }),
    })).json()
    assert.equal(unfollowed.removed, true)
    assert.equal(store.isDshSessionBound('s1'), false)

    await store.appendDshAudit({ kind: 'approval', decision: 'allow', source: 'phone', sessionId: 's1' })
    const audit = await (await fetch(`${base}/jphone/api/dsh/audit?limit=10`)).json()
    assert.equal(audit.audit.length, 1)
    assert.equal(audit.audit[0].decision, 'allow')
  })
})

test('dsh pending routes list and answer through the pending hub', async () => {
  const answered = []
  const fakePending = {
    list: () => ({
      pending: [{
        id: 'p1', kind: 'approval', sessionId: 's1', toolName: 'bash',
        summary: 'rm -rf .next', state: 'open', createdAt: 1,
      }],
      count: 1,
    }),
    answer: async (id, body) => {
      answered.push({ id, body })
      return { ok: true }
    },
  }
  await withServer({ dsh: makeFakeDsh(), dshPending: fakePending }, async ({ base }) => {
    const listed = await (await fetch(`${base}/jphone/api/dsh/pending`)).json()
    assert.equal(listed.pending.length, 1)
    assert.equal(listed.pending[0].toolName, 'bash')

    const res = await (await fetch(`${base}/jphone/api/dsh/pending/p1/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    })).json()
    assert.equal(res.ok, true)
    assert.deepEqual(answered, [{ id: 'p1', body: { decision: 'allow' } }])
  })
})

test('reset pairing rotates the token and invalidates the old credential', async () => {
  await withServer({ dsh: makeFakeDsh(), requireToken: true }, async ({ base, store }) => {
    const oldToken = store.data.pairingToken
    const res = await (await fetch(`${base}/jphone/api/dsh/reset-pairing`, {
      method: 'POST',
      headers: { authorization: `Bearer ${oldToken}`, 'content-type': 'application/json' },
      body: '{}',
    })).json()
    assert.equal(res.ok, true)
    assert.equal(res.pairing.pairingToken.length, 32)
    assert.notEqual(res.pairing.pairingToken, oldToken)

    const denied = await fetch(`${base}/jphone/api/dsh/workspaces`, {
      headers: { authorization: `Bearer ${oldToken}` },
    })
    assert.equal(denied.status, 401)
    const ok = await fetch(`${base}/jphone/api/dsh/workspaces`, {
      headers: { authorization: `Bearer ${res.pairing.pairingToken}` },
    })
    assert.equal(ok.status, 200)
  })
})
