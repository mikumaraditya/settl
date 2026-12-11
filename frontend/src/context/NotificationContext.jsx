/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useAuth } from './AuthContext'
import axios from '../api/axios'
import { createAuthenticatedSocket } from '../api/socket'

const NotificationContext = createContext()

// Generate a unique id for each notification
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

// Transient UI notifications are cached per account. Server-backed alerts
// stay authoritative in MongoDB and are never persisted to browser storage.
const storageKeyFor = (userId) => `settl_notifications:${userId}`

function normalizeReminder(notification) {
  if (notification.type !== 'settlement_schedule_overdue') return notification
  // Older saved alerts still carry this suffix from the retired Trust Score.
  const legacySuffix = ' Complete it to clear the overdue Trust Score impact.'
  if (!notification.body?.endsWith(legacySuffix)) return notification
  return { ...notification, body: notification.body.slice(0, -legacySuffix.length) + ' Open Settle Up to record the payment once sent.' }
}

const loadStored = (userId) => {
  if (!userId) return []
  try {
    const stored = JSON.parse(localStorage.getItem(storageKeyFor(userId)) || '[]')
    if (!Array.isArray(stored)) return []
    return stored
      .filter(notification => !notification.persistent && notification.type !== 'expense')
      .map(notification => {
        if (notification.type !== 'confirmed') return notification
        const amount = /^(₹\s*[\d,.]+)\s+— all settled!$/.exec(notification.body)?.[1]
        if (!amount) return notification
        const confirmer = /^(.*) confirmed your payment$/.exec(notification.title)?.[1]
        return {
          ...notification,
          title: `${amount.replace(/\.00$/, '')} payment confirmed`,
          body: confirmer ? `Confirmed by ${confirmer}` : '',
        }
      })
  } catch {
    return []
  }
}

function applyAlertsUpdate(items, { action, ids }) {
  if (action === 'clear') return items.filter(item => !ids.has(item.id))
  return items.map(item => ids.has(item.id) && !item.read ? { ...item, read: true } : item)
}

export function NotificationProvider({ children }) {
  const { user, refreshSession } = useAuth()
  const notificationUserId = user?._id?.toString?.() || null
  const emailVerified = user?.isEmailVerified === true
  const [serverUnread, setServerUnread] = useState({ userId: null, count: 0 })
  const [alertsRequest, setAlertsRequest] = useState(0)
  const [alertsView, setAlertsView] = useState(null)
  const [balanceUpdate, setBalanceUpdate] = useState(null)
  const [alertsResult, setAlertsResult] = useState(null)
  const [alertsMutation, setAlertsMutation] = useState(null)
  const [alertsMutationFailure, setAlertsMutationFailure] = useState(null)
  const activeAlertsMutation = useRef(null)
  const refreshAfterMutation = useRef(null)
  const alertsRevision = useRef(0)
  const loadAlerts = useRef(null)
  const currentView = alertsView?.userId === notificationUserId ? alertsView : null
  const unreadOnly = currentView?.unreadOnly ?? false
  const before = currentView?.cursors.at(-1) ?? null
  const accountResult = alertsResult?.userId === notificationUserId ? alertsResult : null
  const currentResult = accountResult?.before === before && accountResult.unreadOnly === unreadOnly ? accountResult : null
  const alertsLoading = Boolean(notificationUserId && emailVerified && (
    !currentResult || (currentResult.error && currentResult.request !== alertsRequest)
  ))
  const alertsError = alertsLoading ? '' : currentResult?.error
  const pendingUpdate = alertsMutation?.userId === notificationUserId ? alertsMutation : null
  const alertsUpdateError = alertsMutationFailure?.userId === notificationUserId ? alertsMutationFailure.message : ''
  const [notificationState, setNotificationState] = useState(() => ({
    userId: notificationUserId,
    items: loadStored(notificationUserId),
  }))
  // A different account's state is never rendered while the new account loads.
  const items = notificationState.userId === notificationUserId
    ? notificationState.items
    : loadStored(notificationUserId)
  const accessibleItems = accountResult?.accessChecked ? items : items.filter(item => !item.groupId)
  const notifications = accessibleItems.filter(item => item.persistent ? currentResult?.hasPage : !before)
  const socketRef = useRef(null)
  const joinedGroups = useRef(new Set())

  const setServerUnreadCount = useCallback(updater => {
    setServerUnread(previous => {
      const count = previous.userId === notificationUserId ? previous.count : 0
      return { userId: notificationUserId, count: typeof updater === 'function' ? updater(count) : updater }
    })
  }, [notificationUserId])

  const setNotifications = useCallback((updater) => {
    setNotificationState(previous => {
      const current = previous.userId === notificationUserId
        ? previous.items
        : loadStored(notificationUserId)
      const next = typeof updater === 'function' ? updater(current) : updater
      return { userId: notificationUserId, items: next }
    })
  }, [notificationUserId])

  const refreshAlerts = useCallback(() => {
    if (activeAlertsMutation.current?.userId === notificationUserId) {
      refreshAfterMutation.current = notificationUserId
      return
    }
    setAlertsRequest(previous => previous + 1)
  }, [notificationUserId])

  const syncAlerts = useCallback(() => { void loadAlerts.current?.() }, [])

  function showAlerts(unreadOnly) {
    setAlertsView({ userId: notificationUserId, unreadOnly, cursors: [] })
  }

  function showOlderAlerts() {
    const cursor = currentResult?.nextCursor
    if (!cursor || cursor === before) return
    setAlertsView({ userId: notificationUserId, unreadOnly, cursors: [...(currentView?.cursors || []), cursor] })
  }

  function showNewerAlerts() {
    if (!before) return
    setAlertsView({ userId: notificationUserId, unreadOnly, cursors: currentView.cursors.slice(0, -1) })
  }

  const discardGroupAlerts = useCallback(groupId => {
    if (!groupId) return
    alertsRevision.current += 1
    setNotifications(current => current.filter(item => item.groupId !== groupId))
    refreshAlerts()
  }, [refreshAlerts, setNotifications])

  // Persist only transient notifications, scoped to the signed-in account.
  useEffect(() => {
    if (!notificationUserId) return
    const current = notificationState.userId === notificationUserId
      ? notificationState.items
      : loadStored(notificationUserId)
    const transient = current
      .filter(notification => !notification.persistent)
      .slice(0, 10)
    localStorage.setItem(storageKeyFor(notificationUserId), JSON.stringify(transient))
  }, [notificationUserId, notificationState])

  useEffect(() => () => {
    if (activeAlertsMutation.current?.userId === notificationUserId) {
      activeAlertsMutation.current = null
    }
    if (refreshAfterMutation.current === notificationUserId) refreshAfterMutation.current = null
  }, [notificationUserId])

  // Share a fetch between focus refreshes and the open Alerts inbox.
  useEffect(() => {
    if (!notificationUserId || !emailVerified) return undefined

    const controller = new AbortController()
    let loading = false
    const loadPersistentNotifications = async () => {
      if (loading || activeAlertsMutation.current?.userId === notificationUserId) return
      loading = true
      const revision = alertsRevision.current
      const isCurrent = () => !controller.signal.aborted && revision === alertsRevision.current
      try {
        const { data } = await axios.get('/notifications', {
          signal: controller.signal,
          timeout: 15000,
          params: { before: before || undefined, unread: unreadOnly ? 1 : undefined },
        })
        if (!isCurrent()) return
        const serverNotifications = (data.notifications || []).map(normalizeReminder)
        const groupIds = new Set(data.groupIds || [])
        setServerUnreadCount(Number.isFinite(data.unreadCount) ? data.unreadCount : serverNotifications.filter(n => !n.read).length)
        setNotificationState(previous => {
          const current = previous.userId === notificationUserId ? previous.items : loadStored(notificationUserId)
          const transient = current.filter(notification =>
            !notification.persistent && (!notification.groupId || groupIds.has(notification.groupId)))
          const unique = new Map()
          ;[...serverNotifications, ...transient].forEach(notification => unique.set(notification.id, notification))
          const merged = [...unique.values()].sort((a, b) => b.time - a.time)
          return { userId: notificationUserId, items: merged }
        })
        setAlertsResult({
          userId: notificationUserId, request: alertsRequest, before, unreadOnly, error: '',
          accessChecked: true, hasPage: true, nextCursor: data.nextCursor,
        })
      } catch {
        // Preserve locally cached activity when the API is temporarily unavailable.
        if (isCurrent()) setAlertsResult(previous => {
          const sameAccount = previous?.userId === notificationUserId
          const samePage = sameAccount && previous.before === before && previous.unreadOnly === unreadOnly
          return {
            userId: notificationUserId, request: alertsRequest, before, unreadOnly,
            error: 'Could not load alerts. Please try again.',
            accessChecked: sameAccount && previous.accessChecked,
            hasPage: samePage && previous.hasPage,
            nextCursor: samePage ? previous.nextCursor : null,
          }
        })
      } finally {
        loading = false
      }
    }

    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') loadPersistentNotifications()
    }

    loadAlerts.current = loadPersistentNotifications
    void loadPersistentNotifications()
    window.addEventListener('focus', refreshWhenVisible)
    document.addEventListener('visibilitychange', refreshWhenVisible)
    return () => {
      loadAlerts.current = null
      controller.abort()
      window.removeEventListener('focus', refreshWhenVisible)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
    }
  }, [notificationUserId, emailVerified, alertsRequest, setServerUnreadCount, before, unreadOnly])

  // Setup socket + join all group rooms
  useEffect(() => {
    if (!notificationUserId || !emailVerified) return

    const socket = createAuthenticatedSocket()
    socketRef.current = socket
    const rooms = joinedGroups.current
    let disposed = false
    let hasConnected = false

    // Keep socket rooms aligned with current membership so a removed member
    // stops receiving group events immediately.
    const joinRooms = async () => {
      try {
        const { data: groups } = await axios.get('/groups')
        if (disposed) return
        const currentGroupIds = new Set(groups.map(g => g._id.toString()))

        for (const joinedGroupId of rooms) {
          if (!currentGroupIds.has(joinedGroupId)) {
            socket.emit('leave_group', joinedGroupId)
            rooms.delete(joinedGroupId)
          }
        }

        groups.forEach(g => {
          const groupId = g._id.toString()
          if (rooms.has(groupId)) return
          socket.emit('join_group', groupId)
          rooms.add(groupId)
        })
      } catch { /* silent */ }
    }

    const onConnect = () => {
      rooms.clear()
      void joinRooms()
      refreshAlerts()
      if (hasConnected) onBalanceUpdated()
      hasConnected = true
    }
    const onGroupMembershipUpdated = ({ groupId, removedUserId }) => {
      if (removedUserId === notificationUserId) discardGroupAlerts(groupId)
      void joinRooms()
      onBalanceUpdated()
    }
    const onGroupDeleted = ({ groupId }) => {
      discardGroupAlerts(groupId)
      void joinRooms()
      onBalanceUpdated()
    }
    const onDisconnect = reason => {
      if (reason === 'io server disconnect') void refreshSession()
    }
    const onBalanceUpdated = () => {
      setBalanceUpdate(previous => ({
        userId: notificationUserId,
        revision: previous?.userId === notificationUserId ? previous.revision + 1 : 1,
      }))
    }
    const onNotificationCreated = (notification) => {
      if (notification?.type === 'payment' || notification?.type === 'confirmed') {
        onBalanceUpdated()
      }
      refreshAlerts()
    }
    const str = (id) => id?.toString?.() ?? ''
    const myId = str(notificationUserId)

    // ── Push a new notification ───────────────────────────────────────────
    const push = (type, icon, color, title, body, groupId) => {
      const n = {
        id: uid(), type, icon, color, title, body,
        groupId: str(groupId),
        read: false,
        time: Date.now(),
      }
      setNotifications(prev => [n, ...prev.filter(item => !item.persistent).slice(0, 9), ...prev.filter(item => item.persistent)])
    }

    // ── Handlers ──────────────────────────────────────────────────────────
    const onScheduleProposed = (schedule) => {
      if (str(schedule?.to?._id) !== myId) return
      const date = schedule.dueDate ? new Date(schedule.dueDate).toLocaleDateString('en-IN') : 'a proposed date'
      push(
        'schedule', 'event', '#22d3ee',
        `${schedule.from?.name} proposed a payment date`,
        `₹${Number(schedule.amount).toLocaleString('en-IN')} — proposed for ${date}. Review in Settle Up.`,
        schedule.group
      )
    }

    const onScheduleAccepted = (schedule) => {
      if (str(schedule?.from?._id) !== myId) return
      const date = schedule.dueDate ? new Date(schedule.dueDate).toLocaleDateString('en-IN') : 'the agreed date'
      push(
        'schedule', 'event_available', '#4ade80',
        `${schedule.to?.name} accepted your payment date`,
        `₹${Number(schedule.amount).toLocaleString('en-IN')} — due ${date}.`,
        schedule.group
      )
    }

    const onScheduleRejected = (schedule) => {
      if (str(schedule?.from?._id) !== myId) return
      push(
        'schedule', 'event_busy', '#f87171',
        `${schedule.to?.name} declined your payment date`,
        `Open Settle Up to review the outstanding ${Number(schedule.amount).toLocaleString('en-IN', { style: 'currency', currency: 'INR' })} payment.`,
        schedule.group
      )
    }

    const onScheduleCancelled = (schedule) => {
      const involved = str(schedule?.from?._id) === myId || str(schedule?.to?._id) === myId
      if (!involved) return
      push(
        'schedule', 'event_busy', '#fbbf24',
        'Payment schedule cancelled',
        `₹${Number(schedule.amount).toLocaleString('en-IN')} payment schedule is no longer active.`,
        schedule.group
      )
    }

    const onSettlementDisputed = ({ settlement }) => {
      if (!settlement) return
      // Only the payer should be notified of a dispute
      if (str(settlement?.from?._id) !== myId) return
      push(
        'dispute', 'gavel', '#f87171',
        `${settlement.to?.name} disputed your payment`,
        `₹${Number(settlement.amount).toLocaleString('en-IN')} — submit proof to resolve`,
        settlement.group
      )
    }

    const onSettlementResolved = (settlement) => {
      if (!settlement) return
      const involved = str(settlement?.from?._id) === myId || str(settlement?.to?._id) === myId
      if (!involved) return
      push(
        'resolved', 'verified', '#4ade80',
        'Dispute resolved',
        `₹${Number(settlement.amount).toLocaleString('en-IN')} payment dispute has been closed`,
        settlement.group
      )
    }

    const onEvidenceSubmitted = ({ settlement }) => {
      if (!settlement) return
      // Only the receiver should be notified of evidence
      if (str(settlement?.to?._id) !== myId) return
      push(
        'evidence', 'upload_file', '#fbbf24',
        `${settlement.from?.name} submitted payment proof`,
        `Review evidence for ₹${Number(settlement.amount).toLocaleString('en-IN')}`,
        settlement.group
      )
    }

    const listeners = Object.entries({
      connect: onConnect,
      disconnect: onDisconnect,
      group_members_updated: onGroupMembershipUpdated,
      group_deleted: onGroupDeleted,
      expense_added: onBalanceUpdated,
      expense_updated: onBalanceUpdated,
      expense_deleted: onBalanceUpdated,
      schedule_proposed: onScheduleProposed,
      schedule_accepted: onScheduleAccepted,
      schedule_rejected: onScheduleRejected,
      schedule_cancelled: onScheduleCancelled,
      notification_created: onNotificationCreated,
      payment_request_closed: refreshAlerts,
      settlement_undone: onBalanceUpdated,
      settlement_disputed: onSettlementDisputed,
      settlement_resolved: onSettlementResolved,
      settlement_evidence_submitted: onEvidenceSubmitted,
    })
    listeners.forEach(([event, handler]) => socket.on(event, handler))
    socket.connect()

    return () => {
      disposed = true
      listeners.forEach(([event, handler]) => socket.off(event, handler))
      socket.disconnect()
      socketRef.current = null
      rooms.clear()
    }
  }, [notificationUserId, emailVerified, refreshSession, setNotifications, refreshAlerts, discardGroupAlerts])

  const persistentUnreadCount = serverUnread.userId === notificationUserId ? serverUnread.count : 0
  const updatedNotifications = pendingUpdate ? applyAlertsUpdate(notifications, pendingUpdate) : notifications
  const visibleNotifications = unreadOnly ? updatedNotifications.filter(item => !item.read) : updatedNotifications
  const transientAlerts = accessibleItems.filter(item => !item.persistent)
  const visibleTransient = pendingUpdate ? applyAlertsUpdate(transientAlerts, pendingUpdate) : transientAlerts
  const unreadCount = Math.max(0, persistentUnreadCount - (pendingUpdate?.unreadOffset ?? 0))
    + visibleTransient.filter(item => !item.read).length

  const updateAlerts = async (action, ids, unreadOffset, request, failureMessage) => {
    if (!notificationUserId || alertsLoading || activeAlertsMutation.current?.userId === notificationUserId) return false
    const mutation = { userId: notificationUserId, action, ids, unreadOffset }
    activeAlertsMutation.current = mutation
    // A read started before this update must not replace the restored or committed state.
    alertsRevision.current += 1
    setAlertsMutation(mutation)
    setAlertsMutationFailure(null)

    try {
      await request?.()
      if (activeAlertsMutation.current !== mutation) return false
      setNotifications(items => applyAlertsUpdate(items, mutation))
      if (unreadOffset) setServerUnreadCount(previous => Math.max(0, previous - unreadOffset))
      if (request) refreshAlerts()
      return true
    } catch {
      if (activeAlertsMutation.current === mutation) {
        setAlertsMutationFailure({ userId: notificationUserId, message: failureMessage })
      }
      return false
    } finally {
      if (activeAlertsMutation.current === mutation) activeAlertsMutation.current = null
      if (refreshAfterMutation.current === notificationUserId) {
        refreshAfterMutation.current = null
        refreshAlerts()
      }
      setAlertsMutation(previous => previous === mutation ? null : previous)
    }
  }

  const markAllRead = () => updateAlerts('read', new Set(accessibleItems.map(item => item.id)), persistentUnreadCount,
    () => axios.patch('/notifications/read-all'), 'Could not mark all alerts as read. Please try again.')

  const markRead = (id) => {
    const notification = notifications.find(item => item.id === id)
    if (!notification || notification.read) return true
    return updateAlerts('read', new Set([id]), notification.persistent ? 1 : 0,
      notification.persistent ? () => axios.patch(`/notifications/${id}/read`) : undefined,
      'Could not mark this alert as read. Please try again.')
  }

  const clearAll = () => updateAlerts('clear', new Set(accessibleItems.map(item => item.id)), persistentUnreadCount,
    () => axios.delete('/notifications'), 'Could not clear alerts. Please try again.')

  const joinGroup = (groupId) => {
    if (socketRef.current && groupId) {
      const gStr = groupId.toString()
      if (!joinedGroups.current.has(gStr)) {
        socketRef.current.emit('join_group', gStr)
        joinedGroups.current.add(gStr)
      }
    }
  }

  return (
    <NotificationContext.Provider value={{
      notifications: visibleNotifications, unreadCount, alertsLoading, alertsError,
      balanceUpdateRevision: balanceUpdate?.userId === notificationUserId ? balanceUpdate.revision : 0,
      alertsUpdating: Boolean(pendingUpdate), alertsUpdateError,
      retryAlerts: refreshAlerts, syncAlerts,
      unreadOnly, showAlerts, showOlderAlerts, showNewerAlerts,
      hasOlderAlerts: Boolean(currentResult?.nextCursor), hasNewerAlerts: Boolean(before),
      markAllRead, markRead, clearAll, joinGroup, discardGroupAlerts,
    }}>
      {children}
    </NotificationContext.Provider>
  )
}

export const useNotifications = () => useContext(NotificationContext)
