import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import axios from '../api/axios'
import Navbar from '../components/Navbar'
import { Skeleton, SkeletonRows } from '../components/LoadingSkeleton'
import { useAuth } from '../context/AuthContext'
import { useNotifications } from '../context/NotificationContext'
import { profileLink } from '../utils/profileFlow'
import { getDashboardReminder } from '../utils/accountReminders'
import './Dashboard.css'

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 2 })
const currency = amount => inr.format(Math.abs(amount))
const sumPaise = payments => payments.reduce((total, payment) => total + Math.round(Number(payment.amount || 0) * 100), 0)
const OVERVIEW_TIMEOUT_MS = 8000

function DashboardIcon({ children }) {
  return <span className="material-symbols-outlined" aria-hidden="true">{children}</span>
}

function BalanceAmount({ children, loading, available, main = false }) {
  return (
    <strong className={`dashboard-amount${main ? ' dashboard-amount-main' : ''}`}>
      {loading ? <Skeleton className="dashboard-skeleton" /> : available ? children : 'Unavailable'}
    </strong>
  )
}

function AccountReminder({ user }) {
  const storageKey = `settl:profile-reminders:${user._id}`
  const [dismissedUntil, setDismissedUntil] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) || '{}')
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    } catch { return {} }
  })
  const reminder = getDashboardReminder(user, dismissedUntil)
  if (!reminder) return null
  return (
    <div className={`dashboard-notice dashboard-notice-reminder dashboard-notice-${reminder.id}`}>
      <DashboardIcon>{reminder.icon}</DashboardIcon>
      <div>
        <strong>{reminder.title}</strong>
        <p>{reminder.description}</p>
      </div>
      <Link className="dashboard-link" to={profileLink(reminder.section, '/dashboard')}>{reminder.action}</Link>
      <button type="button" className="dashboard-link" onClick={() => {
        const next = { ...dismissedUntil, [reminder.id]: Date.now() + 7 * 86_400_000 }
        try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch { /* Storage is optional. */ }
        setDismissedUntil(next)
      }}>Later</button>
    </div>
  )
}

export default function Dashboard() {
  const { user } = useAuth()
  const { balanceUpdateRevision } = useNotifications()
  const userId = user?._id
  const [overview, setOverview] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [refreshRequest, setRefreshRequest] = useState(0)

  const firstName = (user?.name || 'there').trim().split(/\s+/)[0]
  const fetchOverview = useCallback(async (signal) => {
    try {
      const { data: groups } = await axios.get('/groups', { signal, timeout: OVERVIEW_TIMEOUT_MS })
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
      const results = await Promise.all(groups.filter(group => !group.isDeleting).map(async group => {
        try {
          const { data } = await axios.get(`/settlements/simplify/${group._id}`, {
            signal, timeout: OVERVIEW_TIMEOUT_MS, params: { timeZone },
          })
          const transactions = data.transactions || []
          return {
            group,
            owe: transactions.filter(payment => payment.from?._id === userId),
            owed: transactions.filter(payment => payment.to?._id === userId),
            pending: [...(data.pendingRequests || []), ...(data.expiredAttempts || [])]
              .filter(payment => payment.to?._id === userId),
            agedReminderAmount: data.agedReminderAmount || 0,
            rejectedUnpaidAmount: data.rejectedUnpaidAmount || 0,
            available: true,
          }
        } catch {
          return { group, available: false }
        }
      }))
      if (!signal.aborted) {
        setOverview(results)
        setError('')
      }
    } catch (err) {
      if (!signal.aborted) setError(err.response?.data?.message || 'Your overview could not be loaded.')
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [userId])

  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => fetchOverview(controller.signal), 0)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [fetchOverview, refreshRequest, balanceUpdateRevision, user?.isEmailVerified])

  useEffect(() => {
    let timer
    function refreshWhenVisible() {
      window.clearTimeout(timer)
      if (document.visibilityState !== 'visible') return
      // A tab switch can fire both events.
      timer = window.setTimeout(() => setRefreshRequest(previous => previous + 1), 50)
    }
    window.addEventListener('focus', refreshWhenVisible)
    document.addEventListener('visibilitychange', refreshWhenVisible)
    return () => {
      window.removeEventListener('focus', refreshWhenVisible)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      window.clearTimeout(timer)
    }
  }, [])

  function retryOverview() {
    setLoading(true)
    setRefreshRequest(previous => previous + 1)
  }

  const visibleOverview = overview
  const overviewLoading = loading
  const availableGroups = visibleOverview.filter(item => item.available).map(item => ({
    ...item, payPaise: sumPaise(item.owe), receivePaise: sumPaise(item.owed),
  }))
  const balanceSummaryAvailable = !error && availableGroups.length === visibleOverview.length
  const totalOwe = availableGroups.reduce((sum, item) => sum + item.payPaise, 0) / 100
  const totalOwed = availableGroups.reduce((sum, item) => sum + item.receivePaise, 0) / 100
  const netBalance = totalOwed - totalOwe
  const hasBalance = totalOwe > 0 || totalOwed > 0
  const groupBalances = availableGroups.filter(item => item.payPaise > 0 || item.receivePaise > 0)
  const unavailableGroups = visibleOverview.filter(item => !item.available)
  const attention = availableGroups.filter(({ pending }) => pending.length).map(({ group, pending }) => ({
    id: 'confirm-' + group._id,
    to: '/settle/' + group._id,
    detail: group.name,
    action: 'Review request',
    tone: 'ready',
    icon: 'payments',
    label: pending.some(payment => payment.status === 'expired')
      ? (pending.length === 1 ? 'Review an expired payment' : `Review ${pending.length} payments`)
      : (pending.length === 1 ? 'Confirm a payment' : `Confirm ${pending.length} payments`),
    amount: sumPaise(pending) / 100,
  }))
  for (const { group, rejectedUnpaidAmount } of availableGroups) {
    if (rejectedUnpaidAmount <= 0) continue
    attention.push({
      id: 'rejected-' + group._id,
      to: '/settle/' + group._id,
      detail: group.name,
      action: 'Review payment',
      tone: 'warning',
      icon: 'report_problem',
      label: 'Payment marked as not received',
      amount: rejectedUnpaidAmount,
    })
  }
  for (const { group, agedReminderAmount } of availableGroups) {
    if (agedReminderAmount <= 0) continue
    attention.push({
      id: 'aged-' + group._id,
      to: '/settle/' + group._id,
      detail: group.name,
      action: 'Settle up',
      tone: 'warning',
      icon: 'schedule',
      label: 'Payment outstanding for a week',
      amount: agedReminderAmount,
    })
  }

  return (
    <div className="app-page dashboard-page min-h-screen pt-14 pb-20 md:pt-0 md:pb-0 md:pl-64">
      <Navbar />
      <main className="dashboard-main">
        <header className="dashboard-header">
          <h1>Good to see you, {firstName}.</h1>
          <Link className="dashboard-link" to={!overviewLoading && balanceSummaryAvailable && !visibleOverview.length ? '/groups?create=1' : '/groups'}>
            {!overviewLoading && balanceSummaryAvailable && !visibleOverview.length ? 'Create a group' : 'View groups'}
            <DashboardIcon>arrow_forward</DashboardIcon>
          </Link>
        </header>

        <AccountReminder key={userId} user={user} />

        {!overviewLoading && !balanceSummaryAvailable && (
          <div className="dashboard-notice" role="alert">
            <DashboardIcon>cloud_off</DashboardIcon>
            <p>{error || 'Some balances and payment requests could not be loaded.'}</p>
            <button type="button" className="dashboard-link" onClick={retryOverview}>Retry</button>
          </div>
        )}

        <div className="dashboard-grid">
          <section className="dashboard-summary" aria-labelledby="dashboard-balances-heading" aria-busy={overviewLoading}>
            <div className="dashboard-summary-heading">
              <DashboardIcon>account_balance_wallet</DashboardIcon>
              <h2 id="dashboard-balances-heading">Your balances</h2>
            </div>
            <div className="dashboard-net">
              <p>Net balance</p>
              <BalanceAmount main loading={overviewLoading} available={balanceSummaryAvailable}>
                {netBalance < 0 ? '−' : netBalance > 0 ? '+' : ''}{currency(netBalance)}
              </BalanceAmount>
              {!overviewLoading && balanceSummaryAvailable && (
                <p>{hasBalance ? 'Across ' + visibleOverview.length + (visibleOverview.length === 1 ? ' group' : ' groups') : visibleOverview.length ? 'All settled across your groups' : 'No group balances yet'}</p>
              )}
            </div>

            <dl className="dashboard-split">
              <div>
                <dt><DashboardIcon>south_west</DashboardIcon> To receive</dt>
                <dd><BalanceAmount loading={overviewLoading} available={balanceSummaryAvailable}>{currency(totalOwed)}</BalanceAmount></dd>
              </div>
              <div>
                <dt><DashboardIcon>north_east</DashboardIcon> To pay</dt>
                <dd><BalanceAmount loading={overviewLoading} available={balanceSummaryAvailable}>{currency(totalOwe)}</BalanceAmount></dd>
              </div>
            </dl>
          </section>

          <section className="dashboard-attention" aria-labelledby="attention-heading" aria-busy={overviewLoading}>
            <div className="dashboard-panel-heading">
              <h2 id="attention-heading">Needs your attention</h2>
              {attention.length > 0 && !overviewLoading && <span className="dashboard-count">{attention.length}</span>}
            </div>

            {overviewLoading ? (
              <div className="loading-panel"><SkeletonRows label="Checking payments…" count={2} /></div>
            ) : attention.length ? (
              <ul className="dashboard-list">
                {attention.map(item => (
                  <li key={item.id}>
                    <Link className="dashboard-row dashboard-action-row" data-tone={item.tone} to={item.to}>
                      <span className="dashboard-tile dashboard-tile-attention"><DashboardIcon>{item.icon}</DashboardIcon></span>
                      <span className="dashboard-row-copy">
                        <strong>{item.label}</strong>
                        <small>{item.detail}</small>
                        <span className="dashboard-row-action">{item.action}</span>
                      </span>
                      {item.amount > 0 ? <span className="dashboard-row-amount">{currency(item.amount)}</span> : null}
                      <DashboardIcon>chevron_right</DashboardIcon>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : balanceSummaryAvailable ? (
              <div className="dashboard-empty">
                <span className="dashboard-tile"><DashboardIcon>check</DashboardIcon></span>
                <strong>{visibleOverview.length ? 'You’re all caught up' : 'Nothing to review yet'}</strong>
                <p>Payment confirmations, outstanding payments, and account actions will appear here.</p>
              </div>
            ) : (
              <p className="dashboard-empty">Payment actions are unavailable right now.</p>
            )}
          </section>
        </div>

        {!overviewLoading && (groupBalances.length > 0 || unavailableGroups.length > 0) && (
          <section className="dashboard-groups" aria-labelledby="dashboard-groups-heading">
            <div className="dashboard-panel-heading">
              <h2 id="dashboard-groups-heading">Balances by group</h2>
            </div>
            <ul className="dashboard-list">
              {groupBalances.map(({ group, payPaise, receivePaise }) => (
                <li key={group._id}>
                  <Link className="dashboard-row dashboard-group-row" to={'/settle/' + group._id}>
                    <span className="dashboard-tile"><DashboardIcon>groups</DashboardIcon></span>
                    <span className="dashboard-row-copy"><strong>{group.name}</strong></span>
                    <span className="dashboard-group-balances">
                      {receivePaise > 0 && <span>To receive <strong>{currency(receivePaise / 100)}</strong></span>}
                      {payPaise > 0 && <span>To pay <strong>{currency(payPaise / 100)}</strong></span>}
                    </span>
                    <DashboardIcon>chevron_right</DashboardIcon>
                  </Link>
                </li>
              ))}
              {unavailableGroups.map(({ group }) => (
                <li key={group._id}>
                  <div className="dashboard-row dashboard-group-row">
                    <span className="dashboard-tile"><DashboardIcon>cloud_off</DashboardIcon></span>
                    <span className="dashboard-row-copy"><strong>{group.name}</strong></span>
                    <span className="dashboard-group-balances">Balance unavailable</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>
    </div>
  )
}
