import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JPhoneStore } from '../lib/store.mjs'

test('store ships DSH settings with auto as the work-session default', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jphone-dsh-store-'))
  try {
    const store = await JPhoneStore.open(dir)
    const settings = store.getDshSettings()
    assert.equal(settings.defaultPermission, 'auto')
    assert.equal(settings.approvalsOnPhone, true)
    assert.equal(settings.pendingReminderMinutes, 5)
    assert.equal(settings.pendingReminderRepeatMinutes, 30)
    assert.equal(settings.pendingReminderMax, 3)
    assert.deepEqual(store.listDshWorkers(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('store persists DSH settings and worker bindings across reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jphone-dsh-store-'))
  try {
    const store = await JPhoneStore.open(dir)
    await store.updateDshSettings({ defaultPermission: 'workspace-write', approvalsOnPhone: false })
    await store.upsertDshWorker({
      sessionId: 's1',
      workspaceId: 'ws-a',
      workspaceTitle: 'Alpha',
      title: '修复分页',
      source: 'dispatch',
      status: 'running',
    })
    await store.upsertDshWorker({
      sessionId: 's1',
      status: 'idle',
      lastMessage: '修好了',
    })

    const reloaded = await JPhoneStore.open(dir)
    assert.equal(reloaded.getDshSettings().defaultPermission, 'workspace-write')
    assert.equal(reloaded.getDshSettings().approvalsOnPhone, false)
    const worker = reloaded.getDshWorker('s1')
    assert.equal(worker.workspaceId, 'ws-a')
    assert.equal(worker.title, '修复分页')
    assert.equal(worker.status, 'idle')
    assert.equal(worker.lastMessage, '修好了')
    assert.equal(worker.source, 'dispatch')
    assert.equal(reloaded.listDshWorkers().length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('store removes a worker binding and caps the audit log', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jphone-dsh-store-'))
  try {
    const store = await JPhoneStore.open(dir)
    await store.upsertDshWorker({ sessionId: 's1', workspaceId: 'ws-a', title: 'A', source: 'adopt' })
    assert.equal(store.isDshSessionBound('s1'), true)
    await store.removeDshWorker('s1')
    assert.equal(store.isDshSessionBound('s1'), false)
    assert.equal(store.getDshWorker('s1'), null)

    for (let i = 0; i < 210; i++) {
      await store.appendDshAudit({ kind: 'approval', requestId: `r${i}`, decision: 'allow' })
    }
    const audit = store.listDshAudit(500)
    assert.equal(audit.length, 200)
    assert.equal(audit[0].requestId, 'r209')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('store can regenerate the pairing token and reports it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jphone-dsh-store-'))
  try {
    const store = await JPhoneStore.open(dir)
    const before = store.data.pairingToken
    const next = await store.regeneratePairingToken()
    assert.notEqual(next, before)
    assert.equal(store.data.pairingToken, next)
    assert.equal(next.length, 32)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('store keeps legacy stores compatible and fills missing DSH fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jphone-dsh-store-'))
  try {
    const store = await JPhoneStore.open(dir)
    // Simulate a legacy payload without the DSH block.
    delete store.data.dsh
    await store.save()
    const reloaded = await JPhoneStore.open(dir)
    assert.equal(reloaded.getDshSettings().defaultPermission, 'auto')
    assert.deepEqual(reloaded.listDshWorkers(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
