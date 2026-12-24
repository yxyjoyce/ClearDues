import { ledgerDb } from './db'
import { coalesceOutbox } from './outbox'
import { supabase } from './supabase'
import type { Debt, OutboxOperation, Repayment } from './types'

type TableName = 'debts' | 'repayments'

function tableFor(entity: OutboxOperation['entity']): TableName {
  return entity === 'debt' ? 'debts' : 'repayments'
}

export function toRemote(entity: OutboxOperation['entity'], payload: Debt | Repayment) {
  if (entity === 'debt') {
    const debt = payload as Debt
    return { id: debt.id, user_id: debt.userId, person: debt.person, direction: debt.direction, initial_amount_cents: debt.initialAmountCents, annual_interest_rate_bps: debt.annualInterestRateBps ?? null, occurred_date: debt.occurredDate ?? debt.updatedAt.slice(0, 10), due_date: debt.dueDate, notes: debt.notes, deleted_at: debt.deletedAt, updated_at: debt.updatedAt }
  }
  const repayment = payload as Repayment
  return { id: repayment.id, user_id: repayment.userId, debt_id: repayment.debtId, amount_cents: repayment.amountCents, date: repayment.date, notes: repayment.notes, deleted_at: repayment.deletedAt, updated_at: repayment.updatedAt }
}

export function fromRemote(entity: OutboxOperation['entity'], row: Record<string, unknown>): Debt | Repayment {
  if (entity === 'debt') return { id: String(row.id), userId: String(row.user_id), person: String(row.person), direction: row.direction as Debt['direction'], initialAmountCents: Number(row.initial_amount_cents), annualInterestRateBps: row.annual_interest_rate_bps == null ? null : Number(row.annual_interest_rate_bps), occurredDate: row.occurred_date ? String(row.occurred_date) : String(row.updated_at).slice(0, 10), dueDate: row.due_date ? String(row.due_date) : null, notes: String(row.notes ?? ''), deletedAt: row.deleted_at ? String(row.deleted_at) : null, updatedAt: String(row.updated_at) }
  return { id: String(row.id), userId: String(row.user_id), debtId: String(row.debt_id), amountCents: Number(row.amount_cents), date: String(row.date), notes: String(row.notes ?? ''), deletedAt: row.deleted_at ? String(row.deleted_at) : null, updatedAt: String(row.updated_at) }
}

async function finishOperation(ids: string[], remote?: Debt | Repayment): Promise<void> {
  await ledgerDb.transaction('rw', ledgerDb.debts, ledgerDb.repayments, ledgerDb.outbox, async () => {
    await ledgerDb.outbox.bulkDelete(ids)
    if (!remote) return
    const entity = 'person' in remote ? 'debt' : 'repayment'
    const pending = await ledgerDb.outbox.filter((item) => item.entity === entity && item.entityId === remote.id).count()
    if (pending) return
    if (entity === 'debt') {
      const current = await ledgerDb.debts.get(remote.id)
      if (!current || current.updatedAt <= remote.updatedAt) await ledgerDb.debts.put(remote as Debt)
    } else {
      const current = await ledgerDb.repayments.get(remote.id)
      if (!current || current.updatedAt <= remote.updatedAt) await ledgerDb.repayments.put(remote as Repayment)
    }
  })
}

type SyncResult = { synced: boolean; pending: number; error?: string }
const syncingAccounts = new Map<string, Promise<SyncResult>>()
const requestedAgain = new Set<string>()

export function syncLedger(userId: string): Promise<SyncResult> {
  const existing = syncingAccounts.get(userId)
  if (existing) { requestedAgain.add(userId); return existing }
  const task = (async () => {
    let result: SyncResult
    do {
      requestedAgain.delete(userId)
      result = await syncAccount(userId)
    } while (result.synced && requestedAgain.has(userId))
    return result
  })().finally(() => {
    if (syncingAccounts.get(userId) === task) { syncingAccounts.delete(userId); requestedAgain.delete(userId) }
  })
  syncingAccounts.set(userId, task)
  return task
}

async function syncAccount(userId: string): Promise<SyncResult> {
  if (!supabase) return { synced: false, pending: await ledgerDb.outbox.count(), error: '未配置 Supabase' }
  const snapshot = (await ledgerDb.outbox.toArray()).filter((item) => item.payload.userId === userId)
  const pending = coalesceOutbox(snapshot)
  for (const operation of pending) {
    const ids = snapshot.filter((item) => item.entity === operation.entity && item.entityId === operation.entityId).map((item) => item.id)
    const table = tableFor(operation.entity)
    const { data: serverRow, error: readError } = await supabase.from(table).select('*').eq('id', operation.entityId).maybeSingle()
    if (readError) return { synced: false, pending: pending.length, error: readError.message }
    if (serverRow && String(serverRow.updated_at) > operation.updatedAt) {
      const local = fromRemote(operation.entity, serverRow)
      await finishOperation(ids, local)
      continue
    }
    const { error } = await supabase.from(table).upsert(toRemote(operation.entity, operation.payload) as never, { onConflict: 'id' })
    if (error) return { synced: false, pending: pending.length, error: error.message }
    await finishOperation(ids)
  }
  for (const entity of ['debt', 'repayment'] as const) {
    const table = entity === 'debt' ? 'debts' : 'repayments'
    const { data, error } = await supabase.from(table).select('*').eq('user_id', userId)
    if (error) return { synced: false, pending: await ledgerDb.outbox.count(), error: error.message }
    for (const row of data ?? []) {
      const remote = fromRemote(entity, row)
      await finishOperation([], remote)
    }
  }
  return { synced: true, pending: await ledgerDb.outbox.count() }
}
