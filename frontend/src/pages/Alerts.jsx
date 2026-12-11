import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import axios from '../api/axios'
import Navbar from '../components/Navbar'
import { SkeletonRows } from '../components/LoadingSkeleton'
import { useNotifications } from '../context/NotificationContext'
import { useAuth } from '../context/AuthContext'
import { profileLink } from '../utils/profileFlow'
import './Alerts.css'

const paymentTypes = new Set([
  'payment', 'confirmed', 'schedule', 'settlement_expired',
  'settlement_schedule_reminder', 'settlement_schedule_overdue',
])
const dayFormat = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' })
const timeFormat = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit' })
const ALERTS_REFRESH_INTERVAL_MS = 30_000

function Icon({ children }) {
  return <span className="material-symbols-outlined" aria-hidden="true">{children}</span>
}

function AlertRow({ alert, time, onOpen, disabled }) {
  return (
    <li>
      <button type="button" className="alerts-row" data-unread={!alert.read} disabled={disabled} onClick={() => onOpen(alert)}>
        <span className="alerts-tile"><Icon>{alert.icon || 'notifications'}</Icon></span>
        <span className="alerts-row-copy">
          <span className="alerts-row-heading">
            <strong>{alert.title}</strong>
            {!alert.read && <span className="alerts-unread-dot"><span className="sr-only">Unread</span></span>}
          </span>
          {alert.body && <span className="alerts-description">{alert.body}</span>}
          {time && <time dateTime={time.toISOString()}>{timeFormat.format(time)}</time>}
        </span>
        {alert.groupId && <Icon>chevron_right</Icon>}
      </button>
    </li>
  )
}

export default function Alerts() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const {
    notifications, unreadCount, alertsLoading, alertsError, alertsUpdating, alertsUpdateError,
    unreadOnly, showAlerts, showOlderAlerts, showNewerAlerts, hasOlderAlerts, hasNewerAlerts,
    retryAlerts, syncAlerts, markAllRead, markRead, clearAll, discardGroupAlerts,
  } = useNotifications()
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState('')
  const inboxActive = useRef(false)
  const inbox = useRef(null)
  useEffect(() => {
    inboxActive.current = true
    return () => { inboxActive.current = false }
  }, [])
  useEffect(() => {
    // A live event can be missed even while the browser socket stays connected.
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') syncAlerts()
    }, ALERTS_REFRESH_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [syncAlerts])
  const waitingForAlerts = alertsLoading && !notifications.length

  const byDay = new Map()
  for (const alert of notifications) {
    const date = new Date(alert.time)
    const time = Number.isNaN(date.getTime()) ? null : date
    const day = time ? dayFormat.format(time) : 'Date unavailable'
    if (!byDay.has(day)) byDay.set(day, [])
    byDay.get(day).push({ alert, time })
  }

  function changePage(showPage) {
    showPage()
    inbox.current?.focus({ preventScroll: true })
    inbox.current?.scrollIntoView({ block: 'start' })
  }

  async function openAlert(alert) {
    if (opening) return
    setOpening(true)
    setOpenError('')
    try {
      // Read alerts can outlive a disconnected tab's last membership update.
      if (alert.groupId) await axios.get(`/groups/${alert.groupId}`)
      if (await markRead(alert.id) && inboxActive.current && alert.groupId) {
        const route = paymentTypes.has(alert.type) ? 'settle' : 'group'
        navigate(`/${route}/${alert.groupId}`)
      }
    } catch (error) {
      if ([403, 404].includes(error.response?.status)) {
        discardGroupAlerts(alert.groupId)
        if (inboxActive.current) setOpenError('This group is no longer available to you.')
      } else if (inboxActive.current) {
        setOpenError('Could not open this alert. Please try again.')
      }
    } finally {
      if (inboxActive.current) setOpening(false)
    }
  }

  return (
    <div className="alerts-page app-page min-h-screen pt-14 pb-20 md:pt-0 md:pb-0 md:pl-64">
      <Navbar />
      <main className="alerts-main">
        <header className="alerts-header">
          <span className="alerts-header-icon"><Icon>notifications</Icon></span>
          <div className="alerts-header-copy">
            <h1>Alerts</h1>
            <p>Payment requests, reminders, and updates from your groups.</p>
          </div>
          {user.isEmailVerified && !waitingForAlerts && !alertsError && (
            <p className="alerts-count" aria-live="polite">
              {unreadCount ? `${unreadCount} unread` : 'No unread alerts'}
            </p>
          )}
        </header>

        <section ref={inbox} tabIndex={-1} className="alerts-inbox" aria-label="Alert inbox" aria-busy={waitingForAlerts}>
          {user.isEmailVerified && (!waitingForAlerts || hasNewerAlerts) && (
            <div className="alerts-toolbar">
              <div className="alerts-filter" role="group" aria-label="Filter alerts">
                <button type="button" disabled={alertsUpdating} aria-pressed={!unreadOnly} onClick={() => showAlerts(false)}>All alerts</button>
                <button type="button" disabled={alertsUpdating} aria-pressed={unreadOnly} onClick={() => showAlerts(true)}>Unread</button>
              </div>
              <div className="alerts-actions">
                <button type="button" disabled={alertsLoading || alertsUpdating || !unreadCount} onClick={async () => {
                  if (await markAllRead() && unreadOnly) showAlerts(true)
                }}>Mark all as read</button>
                <button type="button" disabled={alertsLoading || alertsUpdating || (!hasNewerAlerts && !notifications.length && !unreadCount)} onClick={async () => {
                  if (await clearAll()) showAlerts(false)
                }}>Clear all</button>
              </div>
            </div>
          )}

          {alertsUpdateError && <p className="alerts-error" role="alert">{alertsUpdateError}</p>}
          {openError && <p className="alerts-error" role="alert">{openError}</p>}
          {alertsError && (
            <div className="alerts-toolbar alerts-error" role="alert">
              <p>{alertsError}</p>
              <button type="button" onClick={retryAlerts}>Retry</button>
            </div>
          )}
          {!user.isEmailVerified ? (
            <div className="alerts-empty">
              <span className="alerts-tile"><Icon>notifications_off</Icon></span>
              <h2>No alerts yet</h2>
              <p>Shared group and payment updates will appear here after you verify your email.</p>
              <Link to={profileLink('verification', '/alerts')}>Verify in Profile</Link>
            </div>
          ) : waitingForAlerts ? (
            <div className="loading-panel"><SkeletonRows label="Loading alerts…" /></div>
          ) : byDay.size > 0 ? [...byDay].map(([day, entries]) => (
            <div className="alerts-day" key={day}>
              <h2>{day}</h2>
              <ul className="alerts-list">
                {entries.map(({ alert, time }) => (
                  <AlertRow key={alert.id} alert={alert} time={time} onOpen={openAlert} disabled={opening || alertsLoading || alertsUpdating} />
                ))}
              </ul>
            </div>
          )) : alertsUpdating ? (
            <div className="alerts-empty" role="status">Updating alerts…</div>
          ) : !alertsError && (
            <div className="alerts-empty" role="status">
              <span className="alerts-tile"><Icon>notifications_off</Icon></span>
              <h2>{unreadOnly ? 'No unread alerts here' : 'You’re all caught up'}</h2>
              <p>{unreadOnly ? 'Select All alerts to see earlier updates.' : 'New alerts will appear here.'}</p>
            </div>
          )}
          {(hasOlderAlerts || hasNewerAlerts) && (
            <nav className="alerts-toolbar alerts-pagination" aria-label="Alert pages">
              <button type="button" disabled={!hasNewerAlerts || alertsUpdating} onClick={() => changePage(showNewerAlerts)}>Newer alerts</button>
              <button type="button" disabled={!hasOlderAlerts || alertsLoading || alertsUpdating} onClick={() => changePage(showOlderAlerts)}>Older alerts</button>
            </nav>
          )}
        </section>
      </main>
    </div>
  )
}
