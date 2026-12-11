import { Link, useSearchParams } from 'react-router-dom'
import GroupActivity from './GroupActivity'
import GroupChat from './GroupChat'
import { profileLink } from '../utils/profileFlow'
import { Skeleton, SkeletonRows } from './LoadingSkeleton'
import './GroupLedger.css'

const money = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
})
const monthFormat = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric' })
const dayFormat = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' })

const categories = {
  food: ['restaurant', 'orange'],
  travel: ['flight', 'blue'],
  shopping: ['shopping_bag', 'violet'],
  rent: ['home', 'blue'],
  entertainment: ['theaters', 'violet'],
  fuel: ['local_gas_station', 'orange'],
  groceries: ['shopping_basket', 'green'],
  medical: ['medical_services', 'orange'],
  other: ['receipt_long', 'blue'],
}

function Icon({ children }) {
  return <span className="material-symbols-outlined ledger-icon" aria-hidden="true">{children}</span>
}

function Notice({ children, onRetry }) {
  return (
    <div className="ledger-notice" role="alert">
      <span>{children}</span>
      {onRetry && <button type="button" onClick={onRetry}>Retry</button>}
    </div>
  )
}

function BalanceSummary({ payments, userId, loading, error }) {
  const youOwe = payments.reduce((total, payment) => (
    payment.from?._id === userId ? total + Math.round(payment.amount * 100) : total
  ), 0)
  const owedToYou = payments.reduce((total, payment) => (
    payment.to?._id === userId ? total + Math.round(payment.amount * 100) : total
  ), 0)
  return (
    <section className="ledger-panel ledger-group-summary" aria-labelledby="ledger-balance-heading" aria-busy={loading}>
      <div className="ledger-balance-title">
        <span className="ledger-tile ledger-green"><Icon>account_balance_wallet</Icon></span>
        <h2 id="ledger-balance-heading">Your balance</h2>
      </div>
      <dl className="ledger-balance-totals">
        <div><dt><Icon>south_west</Icon> To receive</dt><dd>{loading ? <Skeleton className="loading-amount" /> : error ? '—' : money.format(owedToYou / 100)}</dd></div>
        <div><dt><Icon>north_east</Icon> To pay</dt><dd>{loading ? <Skeleton className="loading-amount" /> : error ? '—' : money.format(youOwe / 100)}</dd></div>
      </dl>
      <p className="ledger-muted">{loading ? 'Updating balances…' : error ? 'Balances are temporarily unavailable.' : 'Amounts still available to settle.'}</p>
    </section>
  )
}

function GroupPayments({ payments, pendingPayments, userId, loading, error, onRetry }) {
  const participantName = (person, self) => person?._id === userId ? self : person?.name || 'Former member'
  return (
    <section className="ledger-panel ledger-group-payments" aria-labelledby="ledger-payments-heading" aria-busy={loading}>
      <h2 id="ledger-payments-heading">Group payments</h2>
      {error ? <Notice onRetry={onRetry}>{error}</Notice> : loading ? (
        <SkeletonRows label="Loading group balances…" count={2} />
      ) : payments.length || pendingPayments.length ? (
        <ul className="ledger-list">
          {payments.map(payment => (
            <li key={payment.from?._id + ':' + payment.to?._id} className="ledger-payment">
              <span className="ledger-tile ledger-blue"><Icon>arrow_outward</Icon></span>
              <div className="ledger-payment-name">
                <strong>{participantName(payment.from, 'You')}</strong>
                <span className="ledger-muted"> → </span>
                <strong>{participantName(payment.to, 'you')}</strong>
                <p className="ledger-muted">To be paid</p>
              </div>
              <strong className="ledger-money">{money.format(payment.amount)}</strong>
            </li>
          ))}
          {pendingPayments.map(payment => (
            <li key={payment._id} className="ledger-payment">
              <span className="ledger-tile ledger-orange"><Icon>schedule</Icon></span>
              <div className="ledger-payment-name">
                <strong>{participantName(payment.from, 'You')}</strong>
                <span className="ledger-muted"> → </span>
                <strong>{participantName(payment.to, 'you')}</strong>
                <p className="ledger-muted">{payment.status === 'expired' ? 'Original payment awaiting review' : 'Awaiting confirmation'}</p>
              </div>
              <strong className="ledger-money">{money.format(payment.amount)}</strong>
            </li>
          ))}
        </ul>
      ) : (
        <div className="ledger-empty ledger-empty-inline">
          <span className="ledger-tile ledger-green"><Icon>check</Icon></span>
          <div><strong>Everyone is settled up</strong><p className="ledger-muted">There are no outstanding payments.</p></div>
        </div>
      )}
    </section>
  )
}

function ExpenseRow({ expense, userId, renderActions }) {
  const splits = expense.splits || []
  const myShare = splits.find(split => split.user?._id === userId)
  const iPaid = expense.paidBy?._id === userId
  const [icon, color] = categories[expense.category] || categories.other

  return (
    <li>
      <details className="ledger-expense">
        <summary className="ledger-expense-row">
          <span className={'ledger-tile ledger-' + color}><Icon>{icon}</Icon></span>
          <span className="ledger-expense-name">
            <strong>{expense.description}</strong>
            <small className="ledger-muted">
              {iPaid ? 'You paid' : (expense.paidBy?.name || 'Former member') + ' paid'}
              {' · '}{dayFormat.format(new Date(expense.createdAt))}
            </small>
          </span>
          <span className="ledger-expense-amount">
            <strong className="ledger-money">{money.format(expense.amount)}</strong>
            {myShare && <small className="ledger-muted">Your share {money.format(myShare.amount)}</small>}
          </span>
          <span className="ledger-chevron"><Icon>expand_more</Icon></span>
        </summary>
        <div className="ledger-split">
          {splits.length > 0 && (
            <>
              <p className="ledger-muted">Split details</p>
              <dl className="ledger-split-list">
                {splits.map(split => (
                  <div key={split._id || split.user?._id}>
                    <dt>{split.user?._id === userId ? 'You' : split.user?.name || 'Former member'}</dt>
                    <dd className="ledger-money">{money.format(split.amount)}</dd>
                  </div>
                ))}
              </dl>
            </>
          )}
          {renderActions(expense, { iPaid })}
        </div>
      </details>
    </li>
  )
}

function ExpenseHistory({ expenses, userId, loading, error, pageError, hasMore, loadingMore, onMore, onRetry, onAddExpense, renderActions }) {
  const byMonth = new Map()
  for (const expense of expenses) {
    const month = monthFormat.format(new Date(expense.createdAt))
    if (!byMonth.has(month)) byMonth.set(month, [])
    byMonth.get(month).push(expense)
  }

  return (
    <section className="ledger-panel ledger-history" aria-labelledby="ledger-history-heading" aria-busy={loading || loadingMore}>
      <h2 id="ledger-history-heading">Expense history</h2>
      {error && <Notice onRetry={onRetry}>{error}</Notice>}
      {!expenses.length && (loading ? (
        <SkeletonRows label="Loading expenses…" />
      ) : !error && (
        <div className="ledger-empty">
          <span className="ledger-tile ledger-green"><Icon>receipt_long</Icon></span>
          <strong>No expenses yet</strong>
          <p className="ledger-muted">Add the first shared expense to start tracking balances.</p>
          <button type="button" className="ledger-small-button" onClick={onAddExpense}>Add expense</button>
        </div>
      ))}
      {[...byMonth].map(([month, items]) => (
        <section key={month} className="ledger-month" aria-label={month}>
          <h3>{month}</h3>
          <ul className="ledger-list">
            {items.map(expense => (
              <ExpenseRow key={expense._id} expense={expense} userId={userId} renderActions={renderActions} />
            ))}
          </ul>
        </section>
      ))}
      {pageError && <Notice>{pageError}</Notice>}
      {hasMore && (
        <button className="ledger-small-button ledger-load-more" type="button" onClick={onMore} disabled={loadingMore || loading}>
          {loadingMore ? 'Loading…' : pageError ? 'Retry loading older expenses' : 'Load older expenses'}
        </button>
      )}
    </section>
  )
}

export default function GroupLedger({ group, groupSocket, userId, emailVerified, balances, history, onAddExpense, children }) {
  const [searchParams] = useSearchParams()
  const activitySelected = searchParams.get('tab') === 'activity'
  const chatSelected = searchParams.get('tab') === 'chat'
  const expenseParams = new URLSearchParams(searchParams)
  expenseParams.delete('tab')
  const activityParams = new URLSearchParams(searchParams)
  activityParams.set('tab', 'activity')
  const chatParams = new URLSearchParams(searchParams)
  chatParams.set('tab', 'chat')
  const memberCount = group.members?.length || 0
  return (
    <div className="group-ledger group-ledger-detail">
      <Link to="/groups" className="ledger-back"><Icon>arrow_back</Icon> All groups</Link>
      <header className="ledger-header">
        <div className="ledger-heading-copy">
          <h1>{group.name}</h1>
          {group.description && <p className="ledger-description">{group.description}</p>}
          <span className="ledger-group-member-count"><Icon>groups</Icon> {memberCount} {memberCount === 1 ? 'member' : 'members'}</span>
        </div>
        <div className="ledger-actions">
          <button type="button" className="ledger-action ledger-action-primary" onClick={onAddExpense}>
            <Icon>add</Icon> Add expense
          </button>
          <Link to={'/settle/' + group._id} className="ledger-action ledger-action-secondary">
            <Icon>swap_horiz</Icon> Settle up
          </Link>
          <Link to={'/group/' + group._id + '/statement'} className="ledger-action ledger-action-secondary">
            <Icon>description</Icon> Group statement
          </Link>
        </div>
      </header>
      <div className="ledger-grid">
        <BalanceSummary {...balances} userId={userId} />
        <div className="ledger-workspace">
          <nav className="ledger-tabs" aria-label="Group records">
            <Link to={{ search: expenseParams.toString() }} aria-current={activitySelected || chatSelected ? undefined : 'page'} preventScrollReset>
              <Icon>receipt_long</Icon> Expenses
            </Link>
            <Link to={{ search: activityParams.toString() }} aria-current={activitySelected ? 'page' : undefined} preventScrollReset>
              <Icon>history</Icon> Activity
            </Link>
            <Link to={{ search: chatParams.toString() }} aria-current={chatSelected ? 'page' : undefined} preventScrollReset>
              <Icon>chat</Icon> Chat
            </Link>
          </nav>
          {chatSelected && (emailVerified
            ? <GroupChat groupId={group._id} groupSocket={groupSocket} userId={userId} />
            : <section className="ledger-panel ledger-empty">
              <h2>Verify your email to use group chat</h2>
              <p>Verification helps group members know who they’re talking with.</p>
              <Link className="ledger-small-button" to={profileLink('verification', '/group/' + group._id + '?tab=chat')}>Verify in Profile</Link>
            </section>)}
          {!chatSelected && (activitySelected
            ? <GroupActivity key={group._id} groupId={group._id} />
            : <ExpenseHistory {...history} userId={userId} onAddExpense={onAddExpense} />)}
        </div>
        <div className="ledger-group-side">
          <GroupPayments {...balances} userId={userId} />
          {children}
        </div>
      </div>
    </div>
  )
}
