import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import axios from '../api/axios'
import { createAuthenticatedSocket } from '../api/socket'
import Navbar from '../components/Navbar'
import { SkeletonRows } from '../components/LoadingSkeleton'
import { useAuth } from '../context/AuthContext'
import '../components/GroupLedger.css'
import './GroupStatement.css'

const money = new Intl.NumberFormat('en-IN', {
  style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 2,
})
const dateFormat = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' })
const totalMoney = rows => money.format(rows.reduce((sum, row) => sum + Math.round(row.amount * 100), 0) / 100)

function StatementIcon({ children }) {
  return <span className="material-symbols-outlined ledger-icon" aria-hidden="true">{children}</span>
}

function StatementDate({ value }) {
  return value && <time dateTime={value}>{dateFormat.format(new Date(value))}</time>
}

function StatementPaymentRows({ payments, userId, pending = false }) {
  return (
    <ul className="statement-rows">
      {payments.map(payment => (
        <li key={payment.id}>
          <div>
            <strong>{payment.fromId === userId ? 'You' : payment.from}{pending ? ' marked a payment to ' : ' paid '}{payment.toId === userId ? 'you' : payment.to}{pending ? ' as sent' : ''}</strong>
            <p className="ledger-muted"><StatementDate value={payment.date} /></p>
          </div>
          <strong className="statement-amount">{money.format(payment.amount)}</strong>
        </li>
      ))}
    </ul>
  )
}

export default function GroupStatement({ id }) {
  const { user } = useAuth()
  const [statement, setStatement] = useState(null)
  const [error, setError] = useState('')
  const [request, setRequest] = useState(0)
  const [shareStatus, setShareStatus] = useState('')
  const [showLink, setShowLink] = useState(false)
  const shareUrl = new URL('/group/' + id + '/statement', window.location.origin).href

  useEffect(() => {
    let activeRequest
    let refreshTimer
    const socket = user.isEmailVerified ? createAuthenticatedSocket() : null
    function closeStatement({ groupId }) {
      if (groupId !== id) return
      activeRequest?.abort()
      window.clearTimeout(refreshTimer)
      setStatement(null)
      setError('The statement is unavailable while this group is being deleted.')
    }

    async function loadStatement() {
      activeRequest?.abort()
      const controller = new AbortController()
      activeRequest = controller
      try {
        const { data } = await axios.get('/groups/' + id + '/statement', { signal: controller.signal })
        if (controller.signal.aborted) return
        setStatement(data)
        setError('')
      } catch (error) {
        if (controller.signal.aborted) return
        setStatement(null)
        setError(error.response?.data?.message || 'Could not load the group statement.')
      }
    }

    function refreshWhenVisible() {
      window.clearTimeout(refreshTimer)
      if (document.visibilityState !== 'visible') return
      // Returning to the tab can fire both events in quick succession.
      refreshTimer = window.setTimeout(loadStatement, 50)
    }

    void loadStatement()
    socket?.on('connect', () => {
      socket.emit('join_group', id)
      refreshWhenVisible()
    })
    socket?.on('group_deletion_started', closeStatement)
    socket?.on('group_deleted', closeStatement)
    socket?.connect()
    window.addEventListener('focus', refreshWhenVisible)
    document.addEventListener('visibilitychange', refreshWhenVisible)
    return () => {
      socket?.disconnect()
      window.removeEventListener('focus', refreshWhenVisible)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      window.clearTimeout(refreshTimer)
      activeRequest?.abort()
    }
  }, [id, request, user.isEmailVerified])

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(shareUrl)
      setShowLink(false)
      setShareStatus('Statement link copied.')
    } catch {
      setShowLink(true)
      setShareStatus('Select and copy the statement link below.')
    }
  }

  return (
    <div className="app-page group-detail-page min-h-screen md:pl-64 pb-20 md:pb-0 pt-14 md:pt-0">
      <Navbar />
      <main className="app-main group-detail-main">
        <div className="group-ledger group-ledger-detail group-statement">
          <Link to={'/group/' + id} className="ledger-back">← Back to group</Link>
          <header className="ledger-header">
            <div className="ledger-heading-copy">
              {statement && <p className="statement-page-label">Group statement</p>}
              <h1>{statement?.groupName || 'Group statement'}</h1>
            </div>
            {statement && (
              <button type="button" className="ledger-action ledger-action-secondary" onClick={copyLink}>
                <StatementIcon>link</StatementIcon> Copy statement link
              </button>
            )}
          </header>

          {shareStatus && <p role="status">{shareStatus}</p>}
          {showLink && (
            <input className="statement-share-link" aria-label="Statement link" readOnly
              value={shareUrl} onFocus={event => event.currentTarget.select()} />
          )}
          {error ? (
            <div className="ledger-panel ledger-notice" role="alert">
              <span>{error}</span>
              <button type="button" className="ledger-small-button" onClick={() => { setError(''); setRequest(n => n + 1) }}>Retry</button>
            </div>
          ) : !statement ? (
            <div className="ledger-panel"><SkeletonRows label="Loading group statement…" /></div>
          ) : (
            <>
              <p className="ledger-muted statement-access"><StatementIcon>lock</StatementIcon> Read-only · Group members only</p>
              <dl className="statement-summary" aria-label="Statement totals">
                <div><dt>Total expenses</dt><dd>{totalMoney(statement.expenses)}</dd></div>
                <div><dt>Confirmed payments total</dt><dd>{totalMoney(statement.payments)}</dd></div>
              </dl>
              <section className="ledger-panel" aria-labelledby="statement-balances">
                <h2 id="statement-balances"><StatementIcon>account_balance_wallet</StatementIcon> Final balances</h2>
                <p className="ledger-muted">What’s available to settle now. Payments awaiting confirmation or review are set aside.</p>
                <ul className="statement-rows">
                  {statement.balances.map(member => {
                    const available = member.availablePaise ?? member.paise
                    const setAside = Math.abs(member.paise - available)
                    const status = available < 0 ? 'pay' : available > 0 ? 'receive' : setAside ? 'waiting' : 'settled'
                    const hasExpiredReview = statement.expiredPayments?.some(payment => payment.fromId === member.id || payment.toId === member.id)
                    const label = { pay: 'To pay now', receive: 'To receive now', waiting: hasExpiredReview ? 'Awaiting review' : 'Awaiting confirmation', settled: 'Settled' }[status]
                    return (
                      <li key={member.id}>
                        <strong>{member.name}{member.id === user._id && <small className="statement-self">You</small>}</strong>
                        <span className="statement-amount statement-balance" data-status={status}>
                          <span>{label}</span>
                          <strong>{money.format((status === 'waiting' ? setAside : Math.abs(available)) / 100)}</strong>
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </section>
              {Boolean(statement.pendingPayments?.length) && (
                <section className="ledger-panel statement-pending" aria-labelledby="statement-pending">
                  <h2 id="statement-pending"><StatementIcon>schedule</StatementIcon> Awaiting confirmation</h2>
                  <p className="ledger-muted">The sender has recorded these payments. The recipient still needs to confirm receipt in Settle Up.</p>
                  <StatementPaymentRows payments={statement.pendingPayments} userId={user._id} pending />
                  <Link className="ledger-back" to={'/settle/' + id}>Open Settle Up <StatementIcon>arrow_forward</StatementIcon></Link>
                </section>
              )}
              {Boolean(statement.expiredPayments?.length) && (
                <section className="ledger-panel statement-pending" aria-labelledby="statement-expired">
                  <h2 id="statement-expired"><StatementIcon>history</StatementIcon> Expired payments to review</h2>
                  <p className="ledger-muted">Review these original transfers in Settle Up before paying again.</p>
                  <StatementPaymentRows payments={statement.expiredPayments} userId={user._id} pending />
                  <Link className="ledger-back" to={'/settle/' + id}>Open Settle Up <StatementIcon>arrow_forward</StatementIcon></Link>
                </section>
              )}
              <section className="ledger-panel" aria-labelledby="statement-expenses">
                <h2 id="statement-expenses"><StatementIcon>receipt_long</StatementIcon> Expenses</h2>
                {statement.expenses.length ? (
                  <ul className="statement-rows">
                    {statement.expenses.map(expense => (
                      <li key={expense.id}>
                        <div>
                          <strong>{expense.description}</strong>
                          <p className="ledger-muted">{expense.payerId === user._id ? 'You paid' : 'Paid by ' + expense.payer}{expense.date && <> · <StatementDate value={expense.date} /></>}</p>
                        </div>
                        <strong className="statement-amount">{money.format(expense.amount)}</strong>
                      </li>
                    ))}
                  </ul>
                ) : <p className="ledger-muted">No expenses yet.</p>}
              </section>
              <section className="ledger-panel" aria-labelledby="statement-payments">
                <h2 id="statement-payments"><StatementIcon>check_circle</StatementIcon> Confirmed payments</h2>
                {statement.payments.length ? (
                  <StatementPaymentRows payments={statement.payments} userId={user._id} />
                ) : <p className="ledger-muted">No confirmed payments yet.</p>}
              </section>
            </>
          )}
        </div>
      </main>
    </div>
  )
}
