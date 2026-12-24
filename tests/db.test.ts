import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Debt, Repayment } from '../src/types'

const mocks = vi.hoisted(() => ({
  repaymentsTable: { bulkPut: vi.fn() },
  debtsTable: { where: vi.fn(), bulkPut: vi.fn() },
  outboxTable: { bulkPut: vi.fn() },
  transaction: vi.fn(),
}))

vi.mock('dexie', () => ({
  default: class FakeDexie {
    repayments = mocks.repaymentsTable
    outbox = mocks.outboxTable
    debts = mocks.debtsTable
    constructor(_name: string) {}
    version() { return { stores: vi.fn() } }
    transaction(...args: unknown[]) { return mocks.transaction(...args) }
  },
}))

import { ledgerDb, renameDebtPersonOffline, saveRepaymentsOffline } from '../src/db'

const repayment = (id: string): Repayment => ({ id, userId: 'u1', debtId: `d-${id}`, amountCents: 1000, date: '2026-09-03', notes: '', deletedAt: null, updatedAt: '2026-09-03T00:00:00.000Z' })

describe('batch repayment persistence boundary', () => {
  beforeEach(() => {
    ledgerDb.debts = mocks.debtsTable as never
    ledgerDb.repayments = mocks.repaymentsTable as never
    ledgerDb.outbox = mocks.outboxTable as never
    mocks.repaymentsTable.bulkPut.mockReset().mockResolvedValue(undefined)
    mocks.outboxTable.bulkPut.mockReset().mockResolvedValue(undefined)
    mocks.transaction.mockReset().mockImplementation(async (...args: unknown[]) => (args.at(-1) as () => Promise<unknown>)())
    vi.stubGlobal('crypto', { randomUUID: vi.fn().mockReturnValueOnce('outbox-1').mockReturnValueOnce('outbox-2') })
  })

  afterEach(() => vi.unstubAllGlobals())

  it('writes repayments and matching outbox entries through one rw transaction', async () => {
    const records = [repayment('r1'), repayment('r2')]
    await saveRepaymentsOffline(records)

    expect(mocks.transaction).toHaveBeenCalledOnce()
    expect(mocks.transaction).toHaveBeenCalledWith('rw', ledgerDb.repayments, ledgerDb.outbox, expect.any(Function))
    expect(mocks.repaymentsTable.bulkPut).toHaveBeenCalledWith(records)
    expect(mocks.outboxTable.bulkPut).toHaveBeenCalledWith([
      expect.objectContaining({ entity: 'repayment', entityId: 'r1', payload: records[0] }),
      expect.objectContaining({ entity: 'repayment', entityId: 'r2', payload: records[1] }),
    ])
  })

  it('propagates an outbox failure from inside the transaction callback', async () => {
    mocks.outboxTable.bulkPut.mockRejectedValueOnce(new Error('write failed'))
    await expect(saveRepaymentsOffline([repayment('r1'), repayment('r2')])).rejects.toThrow('write failed')
    expect(mocks.transaction).toHaveBeenCalledOnce()
    expect(mocks.repaymentsTable.bulkPut).toHaveBeenCalledOnce()
    expect(mocks.outboxTable.bulkPut).toHaveBeenCalledOnce()
  })

  it('renames only active matching debts of the current account and queues each update', async () => {
    const debt = (id: string, overrides: Partial<Debt> = {}): Debt => ({ id, userId: 'u1', person: ' Alice ', direction: 'owe', initialAmountCents: 100, annualInterestRateBps: 300, dueDate: null, notes: '', deletedAt: null, updatedAt: '2026-01-01T00:00:00.000Z', ...overrides })
    const rows = [debt('a'), debt('b', { person: 'alice', direction: 'owed' }), debt('deleted', { deletedAt: '2026-01-02' }), debt('other', { userId: 'u2' })]
    mocks.debtsTable.where.mockReturnValue({ equals: () => ({ toArray: async () => rows.filter((row) => row.userId === 'u1') }) })
    mocks.debtsTable.bulkPut.mockResolvedValue(undefined)
    const result = await renameDebtPersonOffline('u1', 'alice', ' ALICE ')
    expect(result.map((row) => [row.id, row.person])).toEqual([['a', 'ALICE'], ['b', 'ALICE']])
    expect(result[0]).toMatchObject({ initialAmountCents: 100, annualInterestRateBps: 300 })
    expect(mocks.transaction).toHaveBeenCalledWith('rw', ledgerDb.debts, ledgerDb.outbox, expect.any(Function))
    expect(mocks.outboxTable.bulkPut).toHaveBeenCalledWith(result.map((row) => expect.objectContaining({ entityId: row.id, payload: row })))
  })

  it('rejects a conflicting name before writing', async () => {
    mocks.debtsTable.bulkPut.mockClear()
    mocks.debtsTable.where.mockReturnValue({ equals: () => ({ toArray: async () => [{ person: 'Alice' }, { person: 'Bob' }] }) })
    await expect(renameDebtPersonOffline('u1', 'Alice', ' bob ')).rejects.toThrow('已存在')
    expect(mocks.debtsTable.bulkPut).not.toHaveBeenCalled()
  })
})
