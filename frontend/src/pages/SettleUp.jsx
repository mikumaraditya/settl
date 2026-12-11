import { useState, useEffect, useRef } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import axios from '../api/axios'
import Navbar from '../components/Navbar'
import { Skeleton, SkeletonRows } from '../components/LoadingSkeleton'
import { useAuth } from '../context/AuthContext'
import { createAuthenticatedSocket } from '../api/socket'
import { useNotifications } from '../context/NotificationContext'
import UPIPaymentModal from '../components/UPIPaymentModal'
import ConfirmPaymentPopup from '../components/ConfirmPaymentPopup'
import PaymentDialog, { PaymentSummary } from '../components/PaymentDialog'
import '../components/GroupLedger.css'
import './SettleUp.css'
import { localDate } from '../utils/localDate'
import { profileLink } from '../utils/profileFlow'

const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0 })
const money = amount => currency.format(amount)
const attemptDate = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
const signedMoney = paise => (paise < 0 ? '−' : paise > 0 ? '+' : '') + money(Math.abs(paise) / 100)
const balanceLabel = paise => money(Math.abs(paise) / 100) + (paise < 0 ? ' to pay' : paise > 0 ? ' to receive' : '')
const memberName = (member, userId) => member?._id === userId ? 'You' : member?.name || 'Former member'

const newRequestKey = prefix => {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const randomBytes = crypto.getRandomValues(new Uint8Array(16))
  return prefix + '-' + Array.from(randomBytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function Icon({ children }) {
  return <span className="material-symbols-outlined ledger-icon" aria-hidden="true">{children}</span>
}

function PaymentLine({ icon, tone = 'blue', title, subtitle, amount }) {
  return (
    <div className="settle-payment-line">
      <span className={'ledger-tile ledger-' + tone}><Icon>{icon}</Icon></span>
      <div className="settle-payment-copy"><h3>{title}</h3><p className="ledger-muted">{subtitle}</p></div>
      <strong className="ledger-money">{money(amount)}</strong>
    </div>
  )
}

function PaymentSection({ id, icon, title, children }) {
  return (
    <section className="ledger-panel settle-panel" aria-labelledby={id}>
      <header className="settle-panel-heading">
        <span className="ledger-tile ledger-green"><Icon>{icon}</Icon></span>
        <h2 id={id}>{title}</h2>
      </header>
      <ul className="ledger-list settle-card-list">{children}</ul>
    </section>
  )
}

function BalanceBreakdown({ breakdown, label, amount, onClose }) {
  return (
    <PaymentDialog title="Balance breakdown" className="payment-dialog-review settle-breakdown-dialog" wide
      onClose={onClose} footer={<button type="button" className="ledger-small-button" onClick={onClose}>Back to Settle Up</button>}>
      <dl className="settle-breakdown-totals">
        <div><dt>{label} now</dt><dd>{money(amount / 100)}</dd></div>
        {breakdown && (
          <div><dt>Balance after confirmed payments</dt><dd>{balanceLabel(breakdown.confirmedPaise)}</dd></div>
        )}
        {Boolean(breakdown?.pendingAdjustmentPaise) && (
          <div><dt>Set aside until receipt is confirmed</dt><dd>{money(Math.abs(breakdown.pendingAdjustmentPaise) / 100)}</dd></div>
        )}
      </dl>
      {breakdown?.entries.length ? (
        <>
          <ul className="settle-breakdown-entries" aria-label="Expenses and confirmed payments">
            {breakdown.entries.map(entry => (
              <li key={entry.kind + ':' + entry.id}>
                <span className="settle-entry-icon" aria-hidden="true"><Icon>{entry.kind === 'expense' ? 'receipt_long' : 'check_circle'}</Icon></span>
                <div>
                  <strong>{entry.title}</strong>
                  <p className="ledger-muted">
                    {entry.kind === 'expense' && entry.person ? 'Paid by ' + entry.person : entry.person}
                    {entry.date && <> · <time dateTime={entry.date}>{attemptDate.format(new Date(entry.date))}</time></>}
                  </p>
                </div>
                <div className="settle-entry-amount">
                  <strong className="ledger-money">{signedMoney(entry.changePaise)}</strong>
                  {entry.kind === 'expense' && <small>{entry.changePaise < 0 ? 'Your share' : 'Owed back to you'}</small>}
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : <p className="ledger-muted">{breakdown ? 'No expenses or confirmed payments affect your balance yet.' : 'The balance breakdown could not be loaded.'}</p>}
    </PaymentDialog>
  )
}

function IncomingPayment({ sender, amount, reference, expired, recordedAt, busy, confirming, error, onConfirm, onReject }) {
  return (
    <li className="settle-item settle-incoming" aria-busy={busy}>
      <header className="settle-incoming-heading">
        <span className="ledger-tile ledger-orange"><Icon>south_west</Icon></span>
        <div>
          <p>Payment from</p>
          <h3>{sender}</h3>
        </div>
        <strong className="ledger-money">{money(amount)}</strong>
      </header>
      {reference && (
        <dl className="settle-incoming-reference">
          <dt>UPI reference from sender</dt>
          <dd className="settle-reference">{reference}</dd>
        </dl>
      )}
      {expired && recordedAt && <p className="ledger-muted">Original request recorded {attemptDate.format(new Date(recordedAt))}</p>}
      <p className="settle-next-step"><strong>Your turn.</strong> {expired
        ? 'Review the original transfer and see how recording it affects your balance. If it never arrived, select Not received.'
        : 'Check your UPI or bank app, then confirm receipt or select Not received.'}</p>
      <div className="settle-actions settle-incoming-actions">
        <button type="button" className="ledger-action ledger-action-primary" onClick={onConfirm} disabled={busy}>
          <Icon>check</Icon> {confirming ? 'Confirming…' : expired ? 'Review and confirm' : 'Confirm receipt'}
        </button>
        <button type="button" className="ledger-small-button settle-danger" onClick={onReject} disabled={busy}>Not received</button>
      </div>
      {error && <p className="settle-receipt-error" role="alert">{error}</p>}
    </li>
  )
}

export default function SettleUp() {
  const { id } = useParams()
  return <SettleUpPage key={id} id={id} />
}

function SettleUpPage({ id }) {
  const { user } = useAuth()
  const navigate = useNavigate()
  const { joinGroup } = useNotifications()

  const [transactions, setTransactions]        = useState([])
  const [pendingRequests, setPending]          = useState([])
  const [expiredAttempts, setExpiredAttempts] = useState([])
  const [rejectedAttempts, setRejectedAttempts] = useState([])
  const [reviewAttempt, setReviewAttempt] = useState(null)
  const [balanceBreakdown, setBalanceBreakdown] = useState(null)
  const [breakdownSide, setBreakdownSide] = useState(null)
  const [schedules, setSchedules] = useState([])
  const [loading, setLoading]                  = useState(true)
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [hasLoadedData, setHasLoadedData] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [actionLoading, setActionLoading]      = useState({})
  const [showPaymentModal, setShowPaymentModal]   = useState(false)
  const [showConfirmPopup, setShowConfirmPopup]   = useState(false)
  const [activeTransaction, setActiveTransaction] = useState(null)
  const [paymentCheckVersion, setPaymentCheckVersion] = useState(0)
  const [reviewingExpired, setReviewingExpired] = useState(null)
  const [recordedReceipt, setRecordedReceipt] = useState(null)
  const [rejectingSettlement, setRejectingSettlement] = useState(null)
  const [receiptErrors, setReceiptErrors] = useState({})
  const [rejectError, setRejectError] = useState('')
  const [settleAmounts, setSettleAmounts] = useState({})

  const refreshRequestRef = useRef(0)
  const settlementRequestKeysRef = useRef(new Map())
  const preparedRevisionRef = useRef(0)
  const [discardingPrepared, setDiscardingPrepared] = useState(false)
  const preparedStorageKey = `settl_upi:${user._id}:${id}`
  const [preparedTransfer, setPreparedTransfer] = useState(() => {
    try {
      const stored = JSON.parse(sessionStorage.getItem(preparedStorageKey))
      return stored?.upiIntent && Date.now() - stored.checkedAt < 7 * 86_400_000 ? stored : null
    } catch {
      return null
    }
  })

  function rememberPreparedTransfer(payment) {
    preparedRevisionRef.current += 1
    setPreparedTransfer(payment)
    try {
      sessionStorage.removeItem(preparedStorageKey)
    } catch { /* Earlier versions could only save a transfer in the browser. */ }
  }

  async function discardPreparedTransfer() {
    setDiscardingPrepared(true)
    setActionError('')
    try {
      if (preparedTransfer.persisted) {
        await axios.delete(`/settlements/prepare-upi/${id}`, { data: { upiIntent: preparedTransfer.upiIntent } })
      }
      rememberPreparedTransfer(null)
      await fetchData()
    } catch (error) {
      setActionError(error.response?.data?.message || 'Could not discard the prepared transfer. Please try again.')
    } finally {
      setDiscardingPrepared(false)
    }
  }

  const getSettlementRequestKey = (toUser, amount, scheduleId = null) => {
    const amountPaise = Math.round(Number(amount) * 100)
    const intent = `${id}:${toUser?._id || ''}:${amountPaise}:${scheduleId || 'immediate'}`
    let key = settlementRequestKeysRef.current.get(intent)
    if (!key) {
      key = newRequestKey('settlement')
      settlementRequestKeysRef.current.set(intent, key)
    }
    return key
  }

  const clearSettlementRequestKey = (toUser, amount, scheduleId = null) => {
    const amountPaise = Math.round(Number(amount) * 100)
    const intent = `${id}:${toUser?._id || ''}:${amountPaise}:${scheduleId || 'immediate'}`
    settlementRequestKeysRef.current.delete(intent)
  }

  const getTomorrowDateOnly = () => {
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    return localDate(tomorrow)
  }
  const getLocalTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

  const fetchData = async () => {
    const request = ++refreshRequestRef.current
    const preparedRevision = preparedRevisionRef.current
    setRefreshing(true)
    try {
      const { data } = await axios.get(`/settlements/simplify/${id}`, {
        params: { timeZone: getLocalTimeZone(), breakdown: '1' },
      })
      if (request !== refreshRequestRef.current) return
      const txs = data.transactions || []
      const pending = data.pendingRequests || []

      setTransactions(txs)
      setBalanceBreakdown(data.balanceBreakdown || null)
      setPending(pending)
      setExpiredAttempts(data.expiredAttempts || [])
      setRejectedAttempts(data.rejectedAttempts || [])
      setSchedules(data.scheduleRequests || [])
      if (preparedRevision === preparedRevisionRef.current) {
        setPreparedTransfer(previous => data.preparedUpi || (previous?.persisted ? null : previous))
      }
      setPaymentCheckVersion(version => version + 1)
      setLoadError('')
      setHasLoadedData(true)
    } catch (err) {
      if (request !== refreshRequestRef.current) return
      console.error('Could not load settlement data:', err)
      setLoadError(err.response?.data?.message || 'We could not load settlement details. Please check your connection and try again.')
    } finally {
      if (request === refreshRequestRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }

  const setLoading_ = (key, val) =>
    setActionLoading(prev => ({ ...prev, [key]: val }))

  const handleSettle = async (toUser, amount, scheduleId = null) => {
    const key = `settle-${toUser._id}`
    setActionError('')
    setLoading_(key, true)
    try {
      const idempotencyKey = getSettlementRequestKey(toUser, amount, scheduleId)
      await axios.post('/settlements/settle', {
        groupId: id, toUserId: toUser._id, amount,
        ...(scheduleId ? { scheduleId } : {}),
      }, {
        headers: { 'Idempotency-Key': idempotencyKey },
      })
      clearSettlementRequestKey(toUser, amount, scheduleId)
      await fetchData()
    } catch (err) {
      setActionError(err.response?.data?.message || 'Error requesting settlement')
    } finally { setLoading_(key, false) }
  }

  const handleScheduleResponse = async (schedule, action) => {
    const key = `schedule-${action}-${schedule._id}`
    setActionError('')
    setLoading_(key, true)
    try {
      await axios.post(`/settlements/schedule/${schedule._id}/respond`, { action })
      await fetchData()
    } catch (err) {
      setActionError(err.response?.data?.message || 'Unable to update payment schedule')
    } finally { setLoading_(key, false) }
  }

  const handleScheduleCancel = async (schedule) => {
    const key = `schedule-cancel-${schedule._id}`
    setActionError('')
    setLoading_(key, true)
    try {
      await axios.post(`/settlements/schedule/${schedule._id}/cancel`)
      await fetchData()
    } catch (err) {
      setActionError(err.response?.data?.message || 'Unable to cancel payment schedule')
    } finally { setLoading_(key, false) }
  }

  const formatScheduleDate = (schedule) => {
    const date = schedule.dueDateOnly || new Date(schedule.dueDate).toISOString().slice(0, 10)
    return new Date(`${date}T12:00:00`).toLocaleDateString('en-IN', {
      day: 'numeric', month: 'short', year: 'numeric',
    })
  }

  const handleConfirm = async (settlement) => {
    const key = `confirm-${settlement._id}`
    setActionError('')
    setRecordedReceipt(null)
    setReceiptErrors(previous => ({ ...previous, [settlement._id]: '' }))
    setLoading_(key, true)
    try {
      const expired = settlement.status === 'expired'
      const { data } = await axios.post('/settlements/confirm', { groupId: id, settlementId: settlement._id, reviewExpired: expired })
      if (expired) {
        setReviewingExpired(null)
        setRecordedReceipt(data.amount)
      }
      await fetchData()
    } catch (err) {
      if (err.response?.status === 409) await fetchData()
      setReceiptErrors(previous => ({
        ...previous,
        [settlement._id]: err.response?.data?.message || 'Could not confirm receipt. Try again.',
      }))
    } finally { setLoading_(key, false) }
  }

  const handleCancel = async (settlement) => {
    const key = `cancel-${settlement._id}`
    setActionError('')
    setLoading_(key, true)
    try {
      await axios.delete('/settlements/settle', { data: { groupId: id, settlementId: settlement._id, reviewExpired: settlement.status === 'expired' } })
      await fetchData()
    } catch (err) {
      setActionError(err.response?.data?.message || 'Error cancelling request')
    } finally { setLoading_(key, false) }
  }

  const handleReject = async (settlement) => {
    const key = `reject-${settlement._id}`
    setActionError('')
    setRejectError('')
    setLoading_(key, true)
    try {
      await axios.post('/settlements/reject', { groupId: id, settlementId: settlement._id, reviewExpired: settlement.status === 'expired' })
      setRejectingSettlement(null)
      await fetchData()
    } catch (err) {
      setRejectError(err.response?.data?.message || 'Could not reject the payment request. Try again.')
    } finally { setLoading_(key, false) }
  }

  useEffect(() => {
    const socket = user.isEmailVerified ? createAuthenticatedSocket() : null
    let connected = false
    socket?.on('connect', () => {
      socket.emit('join_group', id)
      if (connected) void fetchData()
      connected = true
    })
    const events = [
      'settlement_requested', 'settlement_done', 'settlement_undone',
      'schedule_proposed', 'schedule_accepted', 'schedule_rejected', 'schedule_cancelled',
      'expense_added', 'expense_deleted', 'expense_updated',
    ]
    for (const event of events) socket?.on(event, fetchData)
    socket?.on('group_members_updated', ({ groupId, removedUserId }) => {
      if (String(groupId) !== id) return
      if (removedUserId === user._id) navigate('/groups', { replace: true })
      else void fetchData()
    })
    socket?.connect()
    if (socket) joinGroup(id)
    window.addEventListener('focus', fetchData)
    const timer = window.setTimeout(fetchData, 0)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', fetchData)
      refreshRequestRef.current += 1
      socket?.disconnect()
    }
    // The keyed page remounts when the group changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, user.isEmailVerified])

  const userId = user._id
  const sumPaise = field => transactions.reduce((total, payment) => (
    payment[field]?._id === userId ? total + Math.round(payment.amount * 100) : total
  ), 0)
  const hasActivity = transactions.length + pendingRequests.length + expiredAttempts.length + rejectedAttempts.length + schedules.length > 0
  const rejectingPayment = Boolean(rejectingSettlement && actionLoading[`reject-${rejectingSettlement._id}`])
  const confirmingExpired = Boolean(reviewingExpired && actionLoading['confirm-' + reviewingExpired._id])
  const getPerson = person => memberName(person, userId)
  const getDirection = ({ from, to }) => getPerson(from) + ' → ' + (to?._id === userId ? 'you' : getPerson(to))

  function renderPending(payment) {
    const payer = payment.from?._id === userId
    const receiver = payment.to?._id === userId
    const expired = payment.status === 'expired'
    const cancelling = actionLoading['cancel-' + payment._id]
    const confirming = actionLoading['confirm-' + payment._id]
    const rejecting = actionLoading['reject-' + payment._id]
    if (receiver) {
      return (
        <IncomingPayment key={payment._id} sender={getPerson(payment.from)} amount={payment.amount}
          reference={payment.upiReference} expired={expired} recordedAt={payment.createdAt} busy={Boolean(confirming || rejecting)} confirming={confirming}
          error={reviewingExpired?._id === payment._id ? null : receiptErrors[payment._id]} onConfirm={() => {
            if (!expired) return handleConfirm(payment)
            setReceiptErrors(previous => ({ ...previous, [payment._id]: '' }))
            setReviewingExpired(payment)
          }} onReject={() => {
            setRejectError('')
            setRejectingSettlement(payment)
          }} />
      )
    }
    return (
      <li key={payment._id} className="settle-item settle-item-pending">
        <PaymentLine icon="schedule" tone="orange" title={getDirection(payment)}
          subtitle={expired ? 'Original payment awaiting review' : payer ? 'Waiting for the recipient to confirm' : 'Waiting for ' + getPerson(payment.to) + ' to confirm'} amount={payment.amount} />
        {payment.upiReference && (
          <div className="settle-inset">
            <p className="ledger-muted">UPI reference provided by the payer</p>
            <p className="settle-reference">{payment.upiReference}</p>
          </div>
        )}
        {payer && (
          <>
            <p className="settle-next-step">{expired
              ? 'Check your bank or UPI history before paying again. Withdraw the request only if the original transfer did not go through.'
              : `${getPerson(payment.to)} needs to check the transfer and confirm receipt.`}</p>
            <button type="button" className="ledger-small-button settle-danger" onClick={() => handleCancel(payment)} disabled={cancelling}>
              {cancelling ? 'Cancelling…' : expired ? 'Withdraw expired request' : 'Cancel request'}
            </button>
          </>
        )}
      </li>
    )
  }

  function renderTransaction(payment, index) {
    const { from, to } = payment
    const payer = from?._id === userId
    const receiver = to?._id === userId
    const canPay = payer && Boolean(to?._id)
    const pending = pendingRequests.some(p => p.from?._id === from?._id && p.to?._id === to?._id)
    const needsReview = expiredAttempts.some(p => p.from?._id === from?._id && p.to?._id === to?._id)
    const schedule = schedules.find(p => p.from?._id === from?._id && p.to?._id === to?._id)
    const proposed = schedule?.status === 'proposed'
    const agreed = schedule?.status === 'accepted' ? schedule : null
    const busy = actionLoading['settle-' + to?._id]
    const typed = settleAmounts[to?._id]
    const amount = typed === undefined ? (agreed?.amount ?? payment.amount) : Number(typed)
    const amountValid = Number.isFinite(amount) && amount >= 0.01 && amount <= payment.amount
      && Math.abs(Math.round(amount * 100) - amount * 100) < 0.000001
    const differsFromSchedule = Boolean(agreed && amount !== agreed.amount)
    const paymentDisabled = busy || pending || needsReview || proposed || differsFromSchedule || !amountValid || Boolean(preparedTransfer)
    const nextStep = needsReview ? 'Review the original transfer' : pending ? 'Awaiting confirmation'
      : payer && preparedTransfer ? 'Review the prepared transfer'
      : payer ? 'Your turn to pay' : getPerson(from) + ' needs to pay'
    return (
      <li key={(from?._id || '') + ':' + (to?._id || '') + ':' + index} className="settle-item">
        <PaymentLine icon={payer ? 'arrow_outward' : 'south_west'} tone={receiver ? 'green' : 'blue'}
          title={getDirection(payment)} subtitle={nextStep} amount={payment.amount} />
        {receiver && !user.upiId?.trim() && (
          <p className="ledger-muted">Add your UPI ID if you want this member to pay you through Settl.{' '}
            <Link className="ledger-small-button" to={profileLink('upi', '/settle/' + id)}>Add UPI ID in Profile</Link>
          </p>
        )}
        {canPay && (
          <>
            {to.upiId && <p className="ledger-muted settle-upi-address">UPI ID <span>{to.upiId}</span></p>}
            <label className="settle-field">
              <span>Amount to settle</span>
              <span className="settle-number">
                <span aria-hidden="true">₹</span>
                <input type="number" inputMode="decimal" min="0.01" max={payment.amount} step="0.01"
                  value={typed ?? (agreed?.amount ?? payment.amount)}
                  onChange={event => setSettleAmounts(prev => ({ ...prev, [to._id]: event.target.value }))} />
              </span>
            </label>
            {needsReview ? <p className="ledger-muted">Review the original transfer before sending another payment.</p> : pending ? <p className="ledger-muted">This payment has a request awaiting confirmation.</p> : proposed ? (
              <p className="ledger-muted">Cancel the date proposal before recording an immediate payment.</p>
            ) : differsFromSchedule ? (
              <p className="ledger-muted">Match the agreed amount of {money(agreed.amount)} or cancel the schedule.</p>
            ) : !amountValid ? (
              <p className="ledger-muted">Enter an amount from ₹0.01 to {money(payment.amount)}, with up to two decimal places.</p>
            ) : amount < payment.amount && typed !== undefined && typed !== '' ? (
              <p className="ledger-muted">{money((Math.round(payment.amount * 100) - Math.round(amount * 100)) / 100)} will remain after this payment is confirmed.</p>
            ) : null}
            <div className="settle-actions">
              {to.upiId && (
                <button type="button" className="ledger-action ledger-action-primary" disabled={paymentDisabled}
                  onClick={() => { setActiveTransaction({ ...payment, amount, scheduleId: agreed?._id || null }); setShowPaymentModal(true) }}>
                  <Icon>qr_code_2</Icon> Pay via UPI
                </button>
              )}
              <button type="button" className={to.upiId ? 'ledger-small-button' : 'ledger-action ledger-action-primary'} disabled={paymentDisabled}
                onClick={() => handleSettle(to, amount, agreed?._id || null)}>
                {busy ? 'Recording…' : 'Mark as paid'}
              </button>
            </div>
            <p className="ledger-muted">{to.upiId ? 'Use “Mark as paid” if you paid outside this flow.' : 'Pay by cash or bank transfer, then mark the payment as paid.'}</p>
          </>
        )}
      </li>
    )
  }

  function renderSchedule(schedule) {
    const payer = schedule.from?._id === userId
    const receiver = schedule.to?._id === userId
    const proposed = schedule.status === 'proposed'
    const agreed = schedule.status === 'accepted'
    const paymentPending = schedule.status === 'payment_pending'
    const date = schedule.dueDateOnly || new Date(schedule.dueDate).toISOString().slice(0, 10)
    const due = schedule.dueStatus || (date < localDate() ? 'overdue'
      : date === localDate() ? 'due_today' : date === getTomorrowDateOnly() ? 'due_tomorrow' : 'upcoming')
    const accepting = actionLoading['schedule-accept-' + schedule._id]
    const declining = actionLoading['schedule-reject-' + schedule._id]
    const cancelling = actionLoading['schedule-cancel-' + schedule._id]
    const status = proposed ? 'Awaiting approval' : agreed ? 'Agreed' : paymentPending ? 'Awaiting payment confirmation' : schedule.status
    return (
      <li key={schedule._id} className="settle-item">
        <PaymentLine icon="calendar_month" title={getDirection(schedule)} subtitle={'Due ' + formatScheduleDate(schedule)} amount={schedule.amount} />
        <p className="ledger-muted">
          {status}
          {agreed && due === 'overdue' && ' · Overdue'}
          {agreed && due === 'due_today' && ' · Due today'}
          {agreed && due === 'due_tomorrow' && ' · Due tomorrow'}
        </p>
        {agreed && <p className="ledger-muted">The balance changes after the receiver confirms payment.</p>}
        {proposed && payer && <p className="ledger-muted">Waiting for {getPerson(schedule.to)} to agree to this date.</p>}
        {(payer || receiver) && !paymentPending && (
          <div className="settle-actions">
            {proposed && receiver && (
              <>
                <button type="button" className="ledger-action ledger-action-primary" onClick={() => handleScheduleResponse(schedule, 'accept')}
                  disabled={accepting || declining || cancelling}>{accepting ? 'Accepting…' : 'Accept date'}</button>
                <button type="button" className="ledger-small-button settle-danger" onClick={() => handleScheduleResponse(schedule, 'reject')}
                  disabled={accepting || declining || cancelling}>{declining ? 'Declining…' : 'Decline'}</button>
              </>
            )}
            <button type="button" className="ledger-small-button" onClick={() => handleScheduleCancel(schedule)}
              disabled={cancelling || accepting || declining}>{cancelling ? 'Cancelling…' : 'Cancel schedule'}</button>
          </div>
        )}
      </li>
    )
  }

  return (
    <div className="app-page settle-page min-h-screen flex flex-col md:pl-64 pb-20 md:pb-0 pt-14 md:pt-0">
      <Navbar />
      <main className="app-main group-detail-main">
        <div className="group-ledger settle-ledger" aria-busy={loading}>
          <Link to={'/group/' + id} className="ledger-back"><Icon>arrow_back</Icon> Back to group</Link>
          <header className="settle-overview">
            <div className="ledger-heading-copy">
              <h1>Settle up</h1>
              <p>Record payments you’ve sent and confirm payments you’ve received.</p>
            </div>
            {(hasLoadedData || loading) && (
              <dl className="settle-overview-balances loading-on-accent" aria-label="Your balance in this group">
                {[['from', 'To pay', 'north_east'], ['to', 'To receive', 'south_west']].map(([side, label, icon]) => {
                  const amount = money(sumPaise(side) / 100)
                  return (
                    <div key={side}>
                      <dt><Icon>{icon}</Icon> {label}</dt>
                      <dd>{hasLoadedData ? (
                        <button className="settle-breakdown-trigger" type="button"
                          aria-label={label + ' ' + amount + ' — view balance breakdown'} aria-haspopup="dialog"
                          onClick={() => setBreakdownSide(side)}>
                          {amount} <Icon>chevron_right</Icon>
                        </button>
                      ) : <Skeleton className="loading-amount" />}</dd>
                    </div>
                  )
                })}
              </dl>
            )}
          </header>

          {loading && <div className="ledger-panel"><SkeletonRows label="Loading payments…" /></div>}

          {loadError && (
            <div className="ledger-notice ledger-panel" role="alert">
              <span>{hasLoadedData ? 'Could not refresh payments. The last loaded information is still shown.' : loadError}</span>
              <button type="button" onClick={fetchData} disabled={refreshing}>{refreshing ? 'Retrying…' : 'Retry'}</button>
            </div>
          )}
          {actionError && (
            <div className="ledger-notice ledger-panel" role="alert">
              <span>{actionError}</span>
              <button type="button" onClick={() => setActionError('')}>Dismiss</button>
            </div>
          )}
          {recordedReceipt !== null && (
            <div className="ledger-panel" role="status">
              <strong>{money(recordedReceipt)} payment confirmed.</strong>{' '}
              <Link className="ledger-small-button" to={'/group/' + id + '/statement'}>View Group Statement</Link>
            </div>
          )}

          {preparedTransfer && (
            <div className="ledger-panel">
              <p>Prepared UPI transfer to <strong>{preparedTransfer.to.name}</strong> for <strong>{money(preparedTransfer.amount)}</strong></p>
              {preparedTransfer.requiresReceipt && <p className="ledger-muted">The UPI link expired. Record the transfer if you paid, or discard it if unpaid.</p>}
              <div className="settle-actions">
                <button type="button" className="ledger-small-button" disabled={discardingPrepared} onClick={() => {
                  setActiveTransaction(preparedTransfer)
                  setShowConfirmPopup(true)
                }}>Record prepared transfer</button>
                {!preparedTransfer.requiresReceipt && <button type="button" className="ledger-small-button" disabled={discardingPrepared} onClick={() => {
                  setActiveTransaction(preparedTransfer)
                  setShowPaymentModal(true)
                }}>Open UPI if unpaid</button>}
                <button type="button" className="ledger-small-button" disabled={discardingPrepared}
                  onClick={discardPreparedTransfer}>{discardingPrepared ? 'Discarding…' : 'Discard if unpaid'}</button>
              </div>
            </div>
          )}

          {hasLoadedData && (
            <>
              {hasActivity ? (
                <div className={'settle-grid' + (transactions.length ? ' settle-grid-with-payments' : '')}>
                  {(pendingRequests.length > 0 || expiredAttempts.length > 0 || rejectedAttempts.length > 0 || schedules.length > 0) && (
                    <div className="settle-secondary">
                      {rejectedAttempts.length > 0 && (
                        <PaymentSection id="settle-rejected-title" icon="report_problem" title="Marked as not received">
                          {rejectedAttempts.map(attempt => (
                            <li key={attempt._id} className="settle-item">
                              <PaymentLine icon="report_problem" tone="orange" title={'You → ' + attempt.recipientName}
                                subtitle="Your turn to review the payment" amount={attempt.outstandingPaise / 100} />
                              <div className="settle-actions">
                                <button type="button" className="ledger-small-button" onClick={() => setReviewAttempt(attempt)}>
                                  Review original attempt
                                </button>
                              </div>
                            </li>
                          ))}
                        </PaymentSection>
                      )}
                      {pendingRequests.length > 0 && (
                        <PaymentSection id="settle-pending-title" icon="schedule" title="Awaiting confirmation">
                          {pendingRequests.map(renderPending)}
                        </PaymentSection>
                      )}
                      {expiredAttempts.length > 0 && (
                        <PaymentSection id="settle-expired-title" icon="history" title="Expired payments to review">
                          {expiredAttempts.map(renderPending)}
                        </PaymentSection>
                      )}
                      {schedules.length > 0 && (
                        <PaymentSection id="settle-schedules-title" icon="event" title="Existing payment schedules">
                          {schedules.map(renderSchedule)}
                        </PaymentSection>
                      )}
                    </div>
                  )}
                  {transactions.length > 0 && (
                    <div className="settle-payments">
                      <PaymentSection id="settle-payments-title" icon="payments" title="Outstanding payments">
                        {transactions.map(renderTransaction)}
                      </PaymentSection>
                    </div>
                  )}
                </div>
              ) : (
                <section className="ledger-panel ledger-empty">
                  <span className="ledger-tile ledger-green"><Icon>check</Icon></span>
                  <h2>Everyone is settled up</h2>
                  <p className="ledger-muted">There are no outstanding payments in this group.</p>
                </section>
              )}
            </>
          )}
        </div>
      </main>

      {showPaymentModal && activeTransaction && (
        <UPIPaymentModal
          groupId={id}
          transaction={activeTransaction}
          validationVersion={paymentCheckVersion}
          onClose={() => { setShowPaymentModal(false); setActiveTransaction(null); void fetchData() }}
          onPrepared={payment => {
            rememberPreparedTransfer(payment)
            setActiveTransaction(payment)
          }}
          onPaymentInitiated={() => {
            setShowPaymentModal(false)
            setShowConfirmPopup(true)
          }}
        />
      )}
      {showConfirmPopup && activeTransaction && (
        <ConfirmPaymentPopup
          transaction={activeTransaction}
          groupId={id}
          onConfirm={() => {
            rememberPreparedTransfer(null)
            setShowConfirmPopup(false)
            setActiveTransaction(null)
            fetchData()
          }}
          onCancel={() => { setShowConfirmPopup(false); setActiveTransaction(null) }}
        />
      )}

      {breakdownSide && (
        <BalanceBreakdown breakdown={balanceBreakdown}
          label={breakdownSide === 'from' ? 'To pay' : 'To receive'} amount={sumPaise(breakdownSide)}
          onClose={() => setBreakdownSide(null)} />
      )}

      {reviewAttempt && (
        <PaymentDialog title="Original payment attempt" className="payment-dialog-review"
          onClose={() => setReviewAttempt(null)} footer={(
            <button type="button" className="ledger-small-button" onClick={() => setReviewAttempt(null)}>Back to Settle Up</button>
          )}>
          <PaymentSummary name={reviewAttempt.recipientName} amount={reviewAttempt.amount} reference={reviewAttempt.upiReference} />
          {reviewAttempt.recordedAt && (
            <p className="ledger-muted">Recorded <time dateTime={reviewAttempt.recordedAt}>{attemptDate.format(new Date(reviewAttempt.recordedAt))}</time></p>
          )}
          {reviewAttempt.reason && <p>{reviewAttempt.reason}</p>}
          <p className="ledger-muted">Check the original transfer in your UPI or bank app before you pay again.</p>
        </PaymentDialog>
      )}

      {reviewingExpired && (
        <PaymentDialog title="Review expired payment" className="payment-dialog-review" busy={confirmingExpired}
          onClose={() => setReviewingExpired(null)} footer={(
            <>
              {receiptErrors[reviewingExpired._id] && <p className="payment-review-error" role="alert">{receiptErrors[reviewingExpired._id]}</p>}
              <div className="payment-actions">
                <button type="button" className="ledger-small-button" disabled={confirmingExpired}
                  onClick={() => setReviewingExpired(null)}>Cancel</button>
                <button type="button" className="ledger-action ledger-action-primary" disabled={confirmingExpired}
                  onClick={() => handleConfirm(reviewingExpired)}>{confirmingExpired ? 'Recording…' : 'Record receipt'}</button>
              </div>
            </>
          )}>
          <PaymentSummary name={getPerson(reviewingExpired.from)} nameLabel="Sender" amount={reviewingExpired.amount}
            reference={reviewingExpired.upiReference} />
          <p>Check your UPI or bank history for this exact transfer. Confirm it only if the amount arrived and you haven’t already recorded it.</p>
          {balanceBreakdown && (
            <dl className="settle-breakdown-totals">
              <div><dt>Your confirmed balance now</dt><dd>{balanceLabel(balanceBreakdown.confirmedPaise)}</dd></div>
              <div><dt>Estimated balance after recording</dt><dd>
                {balanceLabel(balanceBreakdown.confirmedPaise - Math.round(reviewingExpired.amount * 100))}
              </dd></div>
            </dl>
          )}
        </PaymentDialog>
      )}

      {rejectingSettlement && (
        <PaymentDialog title="Reject payment request?" className="payment-dialog-review" busy={rejectingPayment}
          onClose={() => setRejectingSettlement(null)} footer={(
            <>
              {rejectError && <p className="payment-review-error" role="alert">{rejectError}</p>}
              <div className="payment-actions">
                <button type="button" className="ledger-small-button" disabled={rejectingPayment}
                  onClick={() => setRejectingSettlement(null)}>Cancel</button>
                <button type="button" className="ledger-action settle-reject-submit" disabled={rejectingPayment}
                  onClick={() => handleReject(rejectingSettlement)}>{rejectingPayment ? 'Rejecting…' : 'Reject request'}</button>
              </div>
            </>
          )}>
          <PaymentSummary name={getPerson(rejectingSettlement.from)} nameLabel="Sender" amount={rejectingSettlement.amount}
            reference={rejectingSettlement.upiReference} />
          <p className="settle-reject-note">If the transfer didn’t arrive, reject the request to return this payment to the outstanding balance.</p>
        </PaymentDialog>
      )}
    </div>
  )
}
