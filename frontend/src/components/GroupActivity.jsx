import { useEffect, useState } from 'react'
import axios from '../api/axios'
import { SkeletonRows } from './LoadingSkeleton'
import './GroupActivity.css'

const activityTypes = {
  expense_updated: ['edit', 'expense'],
  expense_deleted: ['delete_outline', 'closed'],
  settlement_requested: ['payments', 'payment'],
  settlement_confirmed: ['verified', 'payment'],
  settlement_rejected: ['cancel', 'closed'],
  settlement_cancelled: ['undo', 'closed'],
  settlement_expired: ['schedule', 'closed'],
  schedule_accepted: ['event_available', 'payment'],
  schedule_proposed: ['event', 'payment'],
  schedule_rejected: ['event_busy', 'closed'],
  schedule_cancelled: ['event_busy', 'closed'],
  schedule_completed: ['task_alt', 'payment'],
  member_added: ['person_add', 'group'],
  member_removed: ['person_remove', 'group'],
  member_left: ['logout', 'group'],
  ownership_transferred: ['manage_accounts', 'group'],
  group_created: ['groups', 'group'],
}

const pageSize = 30
const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0 })

const dateLabel = (date) => {
  const value = new Date(date)
  const today = new Date()
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const startDate = new Date(value.getFullYear(), value.getMonth(), value.getDate())
  const days = Math.round((startToday - startDate) / 86400000)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return value.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
}

const timeLabel = (date) => new Date(date).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })

const describeExpenseEdit = ({ before, after } = {}) => {
  if (!before || !after) return []
  const changes = []
  if (before.description !== after.description) changes.push(`Previously “${before.description}”`)
  if (before.amount !== after.amount) {
    changes.push(`Amount changed from ${money.format(before.amount)} to ${money.format(after.amount)}`)
  }
  if (before.category !== after.category) changes.push('Category changed')
  if (before.splitType !== after.splitType || JSON.stringify(before.splits) !== JSON.stringify(after.splits)) changes.push('Split changed')
  return changes
}

const describeActivity = (item) => {
  const actor = item.actor?.name || 'A group member'
  const meta = item.meta || {}
  switch (item.type) {
    case 'expense_updated': return `${actor} edited “${meta.after?.description || meta.before?.description || 'an expense'}”`
    case 'expense_deleted': return `${actor} deleted “${meta.description || 'an expense'}”`
    case 'settlement_requested': return `${actor} marked a payment${meta.toName ? ` to ${meta.toName}` : ''} as paid`
    case 'settlement_confirmed': return `${actor} confirmed a payment${meta.fromName ? ` from ${meta.fromName}` : ''}`
    case 'settlement_rejected': return `${actor} rejected a payment request${meta.fromName ? ` from ${meta.fromName}` : ''}`
    case 'settlement_cancelled': return `${actor} cancelled a payment request`
    case 'settlement_expired': return `Payment request from ${item.actor?.name || 'a group member'} expired`
    case 'schedule_proposed': return `${actor} proposed a payment date`
    case 'schedule_accepted': return `${actor} accepted a payment schedule`
    case 'schedule_rejected': return `${actor} declined a payment schedule`
    case 'schedule_cancelled': return `${actor} cancelled a payment schedule`
    case 'schedule_completed': return `${actor} completed a scheduled payment`
    case 'member_added': return `${actor} added a member to the group`
    case 'member_removed': return `${actor} removed a member from the group`
    case 'member_left': return `${actor} left the group`
    case 'ownership_transferred': return `${actor} transferred ownership to ${meta.newOwnerName || 'another member'}`
    case 'group_created': return `${actor} created ${meta.groupName || 'the group'}`
    default: return `${actor} updated the group`
  }
}

function ActivityRow({ item }) {
  const [icon, tone] = activityTypes[item.type]
  const changes = item.type === 'expense_updated' ? describeExpenseEdit(item.meta ?? {}) : []
  const amount = item.meta?.amount

  return (
    <li className="ledger-activity-row">
      <span className="ledger-activity-marker" data-tone={tone}>
        <span className="material-symbols-outlined ledger-icon" aria-hidden="true">{icon}</span>
      </span>
      <div className="ledger-activity-entry">
        <div className="ledger-activity-copy">
          <strong>{describeActivity(item)}</strong>
          {changes.length > 0 && (
            <ul className="ledger-activity-changes">
              {changes.map(change => <li key={change}>{change}</li>)}
            </ul>
          )}
          <time dateTime={item.createdAt}>{timeLabel(item.createdAt)}</time>
        </div>
        {item.type !== 'expense_updated' && Number.isFinite(amount) && (
          <span className="ledger-activity-amount">{money.format(amount)}</span>
        )}
      </div>
    </li>
  )
}

export default function GroupActivity({ groupId }) {
  const [request, setRequest] = useState({ skip: 0 })
  const [page, setPage] = useState({ request: null, items: [], hasMore: false, error: '' })
  const loading = page.request !== request

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const { data } = await axios.get(`/settlements/group/${groupId}/activity`, {
          params: { view: 'important', limit: pageSize, skip: request.skip },
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        const logs = data.logs.filter(item => Object.hasOwn(activityTypes, item.type))
        setPage(previous => {
          const items = new Map((request.skip ? previous.items : []).map(item => [item._id, item]))
          for (const log of logs) items.set(log._id, log)
          return { request, items: [...items.values()], hasMore: data.hasMore, error: '' }
        })
      } catch (error) {
        if (controller.signal.aborted) return
        const message = error.response?.data?.message || 'Group activity could not be loaded.'
        setPage(previous => ({ ...previous, request, error: message }))
      }
    }
    void load()
    return () => controller.abort()
  }, [groupId, request])

  const byDay = new Map()
  for (const item of page.items) {
    const label = dateLabel(item.createdAt)
    if (!byDay.has(label)) byDay.set(label, [])
    byDay.get(label).push(item)
  }
  const error = loading ? '' : page.error

  return (
    <section className="ledger-panel ledger-activity" aria-labelledby="ledger-activity-heading" aria-busy={loading}>
      <header className="ledger-activity-header">
        <span className="ledger-activity-marker" data-tone="payment">
          <span className="material-symbols-outlined ledger-icon" aria-hidden="true">history</span>
        </span>
        <div>
          <h2 id="ledger-activity-heading">Group activity</h2>
          <p>Expense changes, payments, and member updates.</p>
        </div>
      </header>
      {error && (
        <div className="ledger-notice ledger-activity-notice" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setRequest({ skip: request.skip })}>Retry</button>
        </div>
      )}
      {!page.items.length && (loading ? (
        <div className="ledger-activity-loading"><SkeletonRows label="Loading activity…" /></div>
      ) : !error && !page.hasMore && (
        <div className="ledger-empty">
          <span className="ledger-tile ledger-green"><span className="material-symbols-outlined ledger-icon" aria-hidden="true">history</span></span>
          <strong>No group activity yet</strong>
          <p className="ledger-muted">Expense edits and payment updates will appear here.</p>
        </div>
      ))}
      {[...byDay].map(([day, items]) => (
        <section className="ledger-activity-day" key={day}>
          <h3>{day}</h3>
          <ul className="ledger-activity-stream">
            {items.map(item => <ActivityRow key={item._id} item={item} />)}
          </ul>
        </section>
      ))}
      {page.hasMore && !error && (
        <button
          className="ledger-small-button ledger-load-more"
          type="button"
          onClick={() => setRequest({ skip: request.skip + pageSize })}
          disabled={loading}
        >
          {loading ? 'Loading…' : 'Load older activity'}
        </button>
      )}
    </section>
  )
}
