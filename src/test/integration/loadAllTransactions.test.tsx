/**
 * Loading every transaction for balance calculations.
 *
 * Supabase caps each response at 1,000 rows without reporting an error, so
 * fetchAll must page through the table. All data here is invented.
 */

import { http, HttpResponse }  from 'msw'
import { screen, waitFor }     from '@testing-library/react'
import userEvent               from '@testing-library/user-event'
import { server }              from '../server'
import { SUPABASE_URL, SERVER_ROW_CAP, pagedResponse } from '../handlers'
import { renderWithProviders, resetStores, seedStores } from '../utils'
import { useTransactionStore } from '../../stores/useTransactionStore'
import { useBankAccountStore } from '../../stores/useBankAccountStore'
import { computeBalances }     from '../../lib/balances'
import { DashboardPage }       from '../../pages/DashboardPage'
import { ReconcilePage }       from '../../pages/ReconcilePage'
import type { Transaction }    from '../../types/database'

const TX_URL = `${SUPABASE_URL}/rest/v1/transactions`

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeTx(id: string, patch: Partial<Transaction> = {}): Transaction {
  return {
    id,
    date:            '2024-02-01',
    description:     'Test purchase',
    amount:          -1,
    kind:            'expense',
    envelope_id:     'env-groceries',
    splits:          null,
    how_categorised: 'manual',
    review:          false,
    notes:           null,
    import_batch_id: null,
    bank_account_id: null,
    deleted:         false,
    imported_at:     '2024-02-01T00:00:00Z',
    ...patch,
  }
}

/** 1,200 × -$1 expenses, then a $5,000 opening balance as the oldest row → $3,800. */
const EXPENSES = Array.from({ length: 1200 }, (_, i) =>
  makeTx(`tx-${String(i).padStart(5, '0')}`),
)
const ALL_ROWS = [
  ...EXPENSES,
  makeTx('tx-opening', { date: '2024-01-01', kind: 'opening-balance', amount: 5000 }),
]

const offsetOf = (request: Request) =>
  Number(new URL(request.url).searchParams.get('offset') ?? 0)

function serveAll(cap = SERVER_ROW_CAP) {
  server.use(http.get(TX_URL, ({ request }) => pagedResponse(request, ALL_ROWS, cap)))
}

/** First batch succeeds, every later batch fails. */
function failLaterBatches() {
  server.use(http.get(TX_URL, ({ request }) =>
    offsetOf(request) === 0
      ? pagedResponse(request, ALL_ROWS)
      : HttpResponse.json({ message: 'batch failed' }, { status: 400 }),
  ))
}

function serveBankAccount() {
  server.use(http.get(`${SUPABASE_URL}/rest/v1/bank_accounts`, () =>
    HttpResponse.json([{
      id: 'acc-1', name: 'Test Account', balance: 3800, balance_updated_at: null,
      badge_color: null, account_type: null, created_at: '2024-01-01T00:00:00Z',
    }]),
  ))
}

beforeAll(()  => server.listen({ onUnhandledRequest: 'warn' }))
afterEach(()  => {
  server.resetHandlers()
  resetStores()
  useBankAccountStore.setState({ accounts: [], reconciliations: [] })
})
afterAll(()   => server.close())
beforeEach(() => seedStores())

const store = () => useTransactionStore.getState()

// ── Store ─────────────────────────────────────────────────────────────────────

describe('fetchAll', () => {
  it('includes the oldest opening balance when there are over 1,000 transactions', async () => {
    serveAll()
    await store().fetchAll()

    expect(store().allTransactions).toHaveLength(ALL_ROWS.length)
    expect(computeBalances(store().allTransactions)['env-groceries']).toBe(3800)
    expect(store().allLoaded).toBe(true)
    expect(store().error).toBeNull()
  })

  it('advances by the rows received when the server cap is lower than the batch size', async () => {
    serveAll(300)
    await store().fetchAll()

    expect(store().allTransactions.map(t => t.id)).toEqual(ALL_ROWS.map(t => t.id))
  })

  it('requests active rows in a stable date-then-id order', async () => {
    const urls: URL[] = []
    server.use(http.get(TX_URL, ({ request }) => {
      urls.push(new URL(request.url))
      return pagedResponse(request, ALL_ROWS)
    }))
    await store().fetchAll()

    expect(urls.map(u => u.searchParams.get('offset'))).toEqual(['0', '1000', '1201'])
    for (const u of urls) {
      expect(u.searchParams.get('order')).toBe('date.desc,id.desc')
      expect(u.searchParams.get('deleted')).toBe('eq.false')
    }
  })

  it('sets the error and stores nothing partial when a later batch fails', async () => {
    failLaterBatches()
    await store().fetchAll()

    expect(store().error).toBe('batch failed')
    expect(store().allTransactions).toEqual([])
    expect(store().allLoaded).toBe(false)
    expect(store().isLoading).toBe(false)
  })

  it('marks previously loaded balances as not loaded when a reload fails', async () => {
    serveAll()
    await store().fetchAll()
    failLaterBatches()
    await store().fetchAll()

    expect(store().allLoaded).toBe(false)
    expect(store().error).toBe('batch failed')
  })

  it('stops with an error if the server keeps repeating the same rows', async () => {
    let requests = 0
    server.use(http.get(TX_URL, () => {
      requests++
      // Safety valve so a regression fails the test instead of hanging it
      return HttpResponse.json(requests > 20 ? [] : [makeTx('tx-same')])
    }))
    await store().fetchAll()

    expect(requests).toBe(2)
    expect(store().error).toMatch(/repeated/i)
    expect(store().allLoaded).toBe(false)
  })

  it('does not count a row twice when batches overlap', async () => {
    const shifted = [makeTx('tx-a'), makeTx('tx-b'), makeTx('tx-b'), makeTx('tx-c')]
    server.use(http.get(TX_URL, ({ request }) => pagedResponse(request, shifted, 2)))
    await store().fetchAll()

    expect(store().allTransactions.map(t => t.id)).toEqual(['tx-a', 'tx-b', 'tx-c'])
  })

  it('ignores an older load that finishes after a newer one', async () => {
    let releaseOld = () => {}
    const held = new Promise<void>(resolve => { releaseOld = resolve })
    let first = true
    server.use(http.get(TX_URL, async ({ request }) => {
      if (first) {
        first = false
        await held
        return HttpResponse.json({ message: 'old load failed' }, { status: 400 })
      }
      return pagedResponse(request, ALL_ROWS)
    }))

    const older = store().fetchAll()
    await waitFor(() => expect(first).toBe(false))
    await store().fetchAll()
    releaseOld()
    await older

    expect(store().allLoaded).toBe(true)
    expect(store().error).toBeNull()
    expect(store().allTransactions).toHaveLength(ALL_ROWS.length)
  })
})

describe('changes made while loading', () => {
  it('reloads so an edit made mid-load is not overwritten by older rows', async () => {
    let rows = [makeTx('tx-edit', { amount: -10 })]
    let releaseOld = () => {}
    const held = new Promise<void>(resolve => { releaseOld = resolve })
    let requests = 0
    server.use(
      http.get(TX_URL, async ({ request }) => {
        const snapshot = rows
        if (++requests === 1) await held
        return pagedResponse(request, snapshot)
      }),
      http.patch(TX_URL, () => {
        rows = [makeTx('tx-edit', { amount: -25 })]
        return HttpResponse.json([])
      }),
    )

    const load = store().fetchAll()
    await waitFor(() => expect(requests).toBe(1))
    await store().update('tx-edit', { amount: -25 })
    releaseOld()
    await load

    await waitFor(() => expect(store().isLoading).toBe(false))
    expect(store().allTransactions.map(t => t.amount)).toEqual([-25])
  })
})

// ── Pages ─────────────────────────────────────────────────────────────────────

describe('Dashboard', () => {
  it('shows an error instead of balances when a later batch fails, then recovers', async () => {
    failLaterBatches()
    renderWithProviders(<DashboardPage />)

    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t load/i)
    expect(screen.queryByText('Groceries')).not.toBeInTheDocument()
    expect(screen.queryByText(/\$\d/)).not.toBeInTheDocument()

    serveAll()
    await userEvent.click(screen.getByRole('button', { name: /try again/i }))

    expect(await screen.findByText('$3,800.00')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('Reconcile', () => {
  it('hides totals and blocks reconciling when a later batch fails, then recovers', async () => {
    serveBankAccount()
    failLaterBatches()
    renderWithProviders(<ReconcilePage />)

    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t load/i)
    expect(screen.queryByText(/envelope total/i)).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /mark as reconciled/i })).toBeDisabled()

    serveAll()
    await userEvent.click(screen.getByRole('button', { name: /try again/i }))

    expect(await screen.findByText(/envelopes are balanced/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /mark as reconciled/i })).toBeEnabled()
  })
})
