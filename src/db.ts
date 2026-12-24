import Dexie, { type Table } from 'dexie'
import type { Debt, OutboxOperation, Repayment } from './types'

function normalizeDebt(debt: Debt): Debt {
  return { ...debt, occurredDate: debt.occurredDate ?? debt.updatedAt.slice(0, 10), annualInterestRateBps: debt.annualInterestRateBps ?? null }
}

class LedgerDatabase extends Dexie {
  debts!: Table<Debt, string>
  repayments!: Table<Repayment, string>
  outbox!: Table<OutboxOperation, string>

  constructor() {
    super('mobile-ledger')
    this.version(1).stores({
      debts: 'id, userId, direction, dueDate, updatedAt, deletedAt',
      repayments: 'id, userId, debtId, date, updatedAt, deletedAt',
      outbox: 'id, entity, entityId, updatedAt',
    })
  }
}

export const ledgerDb = new LedgerDatabase()

export async function readLocalLedger(userId: string): Promise<{ debts: Debt[]; repayments: Repayment[] }> {
  const [debts, repayments] = await Promise.all([
    ledgerDb.debts.where('userId').equals(userId).toArray().then((rows) => rows.map(normalizeDebt)),
    ledgerDb.repayments.where('userId').equals(userId).toArray(),
  ])
  return { debts, repayments }
}

export async function saveDebtOffline(debt: Debt): Promise<void> {
  await ledgerDb.transaction('rw', ledgerDb.debts, ledgerDb.outbox, async () => {
    await ledgerDb.debts.put(debt)
    await ledgerDb.outbox.put({ id: crypto.randomUUID(), entity: 'debt', entityId: debt.id, action: 'upsert', payload: debt, updatedAt: debt.updatedAt, attempts: 0 })
  })
}

export async function renameDebtPersonOffline(userId: string, oldName: string, newName: string): Promise<Debt[]> {
  const name = newName.trim()
  const key = (value: string) => value.trim().toLocaleLowerCase()
  if (!userId || !key(oldName) || !name) throw new Error('请输入往来对象名称。')
  if (Array.from(name).length > 120) throw new Error('往来对象名称不能超过120个字符。')
  return ledgerDb.transaction('rw', ledgerDb.debts, ledgerDb.outbox, async () => {
    const rows = (await ledgerDb.debts.where('userId').equals(userId).toArray()).filter((row) => !row.deletedAt)
    const matching = rows.filter((row) => key(row.person) === key(oldName))
    if (!matching.length) throw new Error('往来对象已变更，请重新打开详情。')
    if (key(name) !== key(oldName) && rows.some((row) => key(row.person) === key(name))) throw new Error('该名称已存在，请使用其他名称。')
    const updatedAt = new Date().toISOString()
    const updated = matching.map((row) => ({ ...row, person: name, updatedAt }))
    await ledgerDb.debts.bulkPut(updated)
    await ledgerDb.outbox.bulkPut(updated.map((row) => ({ id: crypto.randomUUID(), entity: 'debt' as const, entityId: row.id, action: 'upsert' as const, payload: row, updatedAt, attempts: 0 })))
    return updated
  })
}

export async function saveRepaymentOffline(repayment: Repayment): Promise<void> {
  await ledgerDb.transaction('rw', ledgerDb.repayments, ledgerDb.outbox, async () => {
    await ledgerDb.repayments.put(repayment)
    await ledgerDb.outbox.put({ id: crypto.randomUUID(), entity: 'repayment', entityId: repayment.id, action: 'upsert', payload: repayment, updatedAt: repayment.updatedAt, attempts: 0 })
  })
}

export async function saveRepaymentsOffline(repayments: Repayment[]): Promise<void> {
  if (!repayments.length) throw new Error('At least one repayment is required.')
  const operations: OutboxOperation[] = repayments.map((repayment) => ({ id: crypto.randomUUID(), entity: 'repayment', entityId: repayment.id, action: 'upsert', payload: repayment, updatedAt: repayment.updatedAt, attempts: 0 }))
  await ledgerDb.transaction('rw', ledgerDb.repayments, ledgerDb.outbox, async () => {
    await ledgerDb.repayments.bulkPut(repayments)
    await ledgerDb.outbox.bulkPut(operations)
  })
}

export async function softDeleteOffline(entity: 'debt' | 'repayment', id: string, updatedAt: string): Promise<void> {
  if (entity === 'debt') {
    await ledgerDb.transaction('rw', ledgerDb.debts, ledgerDb.outbox, async () => {
      const current = await ledgerDb.debts.get(id)
      if (!current) return
      const deleted = { ...current, deletedAt: updatedAt, updatedAt }
      await ledgerDb.debts.put(deleted)
      await ledgerDb.outbox.put({ id: crypto.randomUUID(), entity, entityId: id, action: 'delete', payload: deleted, updatedAt, attempts: 0 })
    })
  } else {
    await ledgerDb.transaction('rw', ledgerDb.repayments, ledgerDb.outbox, async () => {
      const current = await ledgerDb.repayments.get(id)
      if (!current) return
      const deleted = { ...current, deletedAt: updatedAt, updatedAt }
      await ledgerDb.repayments.put(deleted)
      await ledgerDb.outbox.put({ id: crypto.randomUUID(), entity, entityId: id, action: 'delete', payload: deleted, updatedAt, attempts: 0 })
    })
  }
}
