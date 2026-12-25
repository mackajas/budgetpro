/**
 * Shown in place of envelope balances until every transaction has loaded.
 * Displays a spinner while loading, or an error with a retry if loading failed.
 */

import { AlertTriangle } from 'lucide-react'
import { useTransactionStore } from '../stores/useTransactionStore'

export function BalancesLoadStatus() {
  const { error, isLoading, fetchAll } = useTransactionStore()

  if (isLoading || !error) {
    return (
      <div className="card p-8 mb-6 flex justify-center">
        <span className="spinner" style={{ color: 'var(--text-subtle)' }} />
      </div>
    )
  }

  return (
    <div className="card mb-6" role="alert">
      <div className="empty-state">
        <AlertTriangle className="empty-state-icon" />
        <p className="empty-state-title">Couldn’t load your balances</p>
        <p className="empty-state-body">
          Some transactions didn’t load, so balances are hidden to avoid showing wrong amounts.
        </p>
        <button className="btn-primary mt-2" onClick={() => void fetchAll()}>
          Try again
        </button>
      </div>
    </div>
  )
}
