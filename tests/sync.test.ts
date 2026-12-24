import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Debt, OutboxOperation } from '../src/types'

const state = vi.hoisted(() => ({
  debts: new Map<string, Debt>(),
  outbox: [] as OutboxOperation[],
  remote: null as Record<string, unknown> | null,
  onRead: () => {},
  onSend: () => {},
}))

vi.mock('../src/db', () => ({
  ledgerDb: {
    debts: { get: async (id: string) => state.debts.get(id), put: async (row: Debt) => { state.debts.set(row.id, row) } },
    repayments: { get: async () => undefined, put: async () => {} },
    outbox: {
      toArray: async () => [...state.outbox],
      count: async () => state.outbox.length,
      bulkDelete: async (ids: string[]) => { state.outbox = state.outbox.filter((item) => !ids.includes(item.id)) },
      filter: (predicate: (item: OutboxOperation) => boolean) => ({ count: async () => state.outbox.filter(predicate).length }),
    },
    transaction: async (...args: unknown[]) => (args.at(-1) as () => Promise<void>)(),
  },
}))

vi.mock('../src/supabase', () => ({
  supabase: { from: (table: string) => ({
    select: () => ({ eq: (_field: string, value: string) => value === 'd1'
      ? { maybeSingle: async () => { state.onRead(); return { data: state.remote, error: null } } }
      : Promise.resolve({ data: table === 'debts' && state.remote ? [state.remote] : [], error: null }) }),
    upsert: async () => { state.onSend(); return { error: null } },
  }) },
}))

import { syncLedger, toRemote } from '../src/sync'

const debt = (person: string, updatedAt: string): Debt => ({ id: 'd1', userId: 'u1', person, direction: 'owe', initialAmountCents: 10000, annualInterestRateBps: null, dueDate: null, notes: '', deletedAt: null, updatedAt })
const old = debt('Old', '2026-01-01T00:00:00.000Z')
const renamed = debt('New', '2026-01-03T00:00:00.000Z')
const operation = (id: string, payload: Debt): OutboxOperation => ({ id, entity: 'debt', entityId: payload.id, action: 'upsert', payload, updatedAt: payload.updatedAt, attempts: 0 })
function rename() { state.debts.set('d1', renamed); state.outbox.push(operation('new', renamed)) }

beforeEach(() => {
  state.debts.clear()
  state.debts.set('d1', old)
  state.outbox = [operation('old', old)]
  state.remote = null
  state.onRead = () => {}
  state.onSend = () => {}
})

describe('sync concurrent edits', () => {
  it('preserves a rename queued while the old operation is being sent and pulled', async () => {
    state.onSend = rename
    state.remote = toRemote('debt', old)
    const result = await syncLedger('u1')
    expect(result.pending).toBe(1)
    expect(state.outbox.map((item) => item.id)).toEqual(['new'])
    expect(state.debts.get('d1')).toEqual(renamed)
  })

  it('does not apply a newer server row over an edit made during the read', async () => {
    state.remote = toRemote('debt', debt('Server', '2026-01-02T00:00:00.000Z'))
    state.onRead = rename
    await syncLedger('u1')
    expect(state.outbox.map((item) => item.id)).toEqual(['new'])
    expect(state.debts.get('d1')).toEqual(renamed)
  })
})
