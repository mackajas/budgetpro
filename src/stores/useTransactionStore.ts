import { create } from 'zustand'
import { supabase } from '../lib/supabase'
import type { Transaction, TransactionKind } from '../types/database'

const PAGE_SIZE = 50

/** Rows requested per batch by loadAllActive. The server may return fewer. */
const BATCH_SIZE = 1000

/** Identifies the newest fetchAll call, so an older overlapping one is discarded. */
let latestLoad = 0

/**
 * Loads every active transaction, newest first, optionally only those dated
 * within `range` (inclusive).
 *
 * Supabase silently caps the rows per response, so a short batch does not mean
 * the end of the table: advance by the rows received and stop on an empty batch.
 * Throws if any batch fails, so callers never see a partial list.
 */
export async function loadAllActive(range?: { from: string; to: string }): Promise<Transaction[]> {
  const byId = new Map<string, Transaction>()
  let offset = 0

  for (;;) {
    let q = supabase
      .from('transactions')
      .select('*')
      .eq('deleted', false)
    if (range) q = q.gte('date', range.from).lte('date', range.to)

    const { data, error } = await q
      .order('date', { ascending: false })
      .order('id',   { ascending: false })   // unique tiebreaker keeps batches stable
      .range(offset, offset + BATCH_SIZE - 1)
    if (error) throw new Error(error.message)

    const batch = (data ?? []) as Transaction[]
    if (batch.length === 0) return [...byId.values()]

    const sizeBefore = byId.size
    for (const t of batch) byId.set(t.id, t)
    if (byId.size === sizeBefore) throw new Error('Server repeated the same transactions')

    offset += batch.length
  }
}

export interface TransactionFilters {
  envelopeId:  string | null
  search:      string
  dateFrom:    string | null
  dateTo:      string | null
  kind:        TransactionKind | null
  unassigned:  boolean
}

const defaultFilters: TransactionFilters = {
  envelopeId:  null,
  search:      '',
  dateFrom:    null,
  dateTo:      null,
  kind:        null,
  unassigned:  false,
}

interface TransactionState {
  transactions: Transaction[]
  allTransactions: Transaction[]  // full unfiltered dataset for balance calculations
  allLoaded:    boolean           // allTransactions is complete; don't show balances until true
  filters:      TransactionFilters
  page:         number
  hasMore:      boolean
  isLoading:    boolean
  isFetching:   boolean           // background refetch
  error:        string | null
  reviewCount:  number
}

interface TransactionActions {
  fetchAll:      () => Promise<void>
  fetchPage:     () => Promise<void>
  nextPage:      () => void
  setFilters:    (f: Partial<TransactionFilters>) => void
  resetFilters:  () => void
  add:           (t: Omit<Transaction, 'id' | 'imported_at'>) => Promise<Transaction>
  update:        (id: string, patch: Partial<Transaction>) => Promise<void>
  softDelete:    (id: string) => Promise<void>
  invalidate:    () => Promise<void>
}

export const useTransactionStore = create<TransactionState & TransactionActions>((set, get) => ({
  transactions:    [],
  allTransactions: [],
  allLoaded:       false,
  filters:         defaultFilters,
  page:            0,
  hasMore:         true,
  isLoading:       false,
  isFetching:      false,
  error:           null,
  reviewCount:     0,

  fetchAll: async () => {
    const load = ++latestLoad
    set({ isLoading: true, allLoaded: false, error: null })
    try {
      const all = await loadAllActive()
      if (load !== latestLoad) return
      const reviewCount = all.filter(t =>
        t.review && !t.envelope_id && !t.splits && t.kind !== 'paycheque' && t.kind !== 'ignored'
      ).length
      set({ allTransactions: all, allLoaded: true, isLoading: false, reviewCount })
    } catch (e) {
      if (load !== latestLoad) return
      set({ isLoading: false, error: e instanceof Error ? e.message : 'Failed to load transactions' })
    }
  },

  fetchPage: async () => {
    const { page, filters } = get()
    set({ isFetching: true })

    let rows: Transaction[]
    let fetchError: string | null

    if (filters.envelopeId) {
      // Use RPC to also match paycheque/split rows where the envelope appears
      // as a key in the splits JSONB map (splits ? uuid), which PostgREST
      // does not expose as a standard filter operator.
      const { data, error } = await supabase.rpc('transactions_for_envelope', {
        p_envelope_id: filters.envelopeId,
        p_kind:        filters.kind ?? null,
        p_date_from:   filters.dateFrom ?? null,
        p_date_to:     filters.dateTo ?? null,
        p_search:      filters.search || null,
        p_limit:       PAGE_SIZE,
        p_offset:      page * PAGE_SIZE,
      })
      rows       = (data ?? []) as Transaction[]
      fetchError = error?.message ?? null
    } else {
      let q = supabase
        .from('transactions')
        .select('*')
        .eq('deleted', false)
        .order('date', { ascending: false })
        .range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1)

      // Ignored transactions are hidden by default; selecting "Ignored" in the
      // kind filter shows only ignored rows; any other kind filter excludes them naturally.
      if (filters.kind)       q = q.eq('kind', filters.kind)
      else                    q = q.neq('kind', 'ignored')
      if (filters.dateFrom)   q = q.gte('date', filters.dateFrom)
      if (filters.dateTo)     q = q.lte('date', filters.dateTo)
      if (filters.unassigned) q = q.is('envelope_id', null).is('splits', null)
      if (filters.search)     q = q.ilike('description', `%${filters.search}%`)

      const { data, error } = await q
      rows       = (data ?? []) as Transaction[]
      fetchError = error?.message ?? null
    }

    if (fetchError) {
      set({ isFetching: false, error: fetchError })
    } else {
      set(s => ({
        transactions: page === 0 ? rows : [...s.transactions, ...rows],
        hasMore:      rows.length === PAGE_SIZE,
        isFetching:   false,
      }))
    }
  },

  nextPage: () => {
    if (!get().hasMore || get().isFetching) return
    set(s => ({ page: s.page + 1 }))
    get().fetchPage()
  },

  setFilters: (f) => {
    set(s => ({ filters: { ...s.filters, ...f }, page: 0, transactions: [], hasMore: true }))
    get().fetchPage()
  },

  resetFilters: () => {
    set({ filters: defaultFilters, page: 0, transactions: [], hasMore: true })
    get().fetchPage()
  },

  add: async (t) => {
    const { data, error } = await supabase
      .from('transactions')
      .insert(t)
      .select()
      .single()
    if (error) throw new Error(error.message)
    const tx = data as Transaction
    set(s => ({
      transactions:    [tx, ...s.transactions],
      allTransactions: [tx, ...s.allTransactions],
    }))
    if (get().isLoading) void get().fetchAll()   // rows already fetched may predate this change
    return tx
  },

  update: async (id, patch) => {
    const { error } = await supabase
      .from('transactions')
      .update(patch)
      .eq('id', id)
    if (error) throw new Error(error.message)
    const apply = (arr: Transaction[]) =>
      arr.map(t => t.id === id ? { ...t, ...patch } : t)
    set(s => ({
      transactions:    apply(s.transactions),
      allTransactions: apply(s.allTransactions),
      reviewCount: s.allTransactions.filter(t =>
        t.id === id
          ? (patch.review ?? t.review) && !(patch.envelope_id ?? t.envelope_id) && !(patch.splits ?? t.splits) && (patch.kind ?? t.kind) !== 'paycheque' && (patch.kind ?? t.kind) !== 'ignored'
          : t.review && !t.envelope_id && !t.splits && t.kind !== 'paycheque' && t.kind !== 'ignored'
      ).length,
    }))
    if (get().isLoading) void get().fetchAll()   // rows already fetched may predate this change
  },

  softDelete: async (id) => {
    await get().update(id, { deleted: true })
    set(s => ({
      transactions:    s.transactions.filter(t => t.id !== id),
      allTransactions: s.allTransactions.filter(t => t.id !== id),
    }))
  },

  invalidate: async () => {
    set({ page: 0 })
    await Promise.all([get().fetchAll(), get().fetchPage()])
  },
}))
