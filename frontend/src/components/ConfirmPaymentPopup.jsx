import { useRef, useState } from 'react'
import axios from '../api/axios'
import PaymentDialog, { PaymentSummary } from './PaymentDialog'

export default function ConfirmPaymentPopup({ transaction, groupId, onConfirm, onCancel }) {
  const { to, amount } = transaction

  const [loading, setLoading] = useState(false)
  const [error, setError]     = useState('')
  const [recordSentTransfer, setRecordSentTransfer] = useState(Boolean(transaction.requiresReceipt))
  const [reference, setReference] = useState('')
  const submitting = useRef(false)
  const bankReference = reference.trim()
  const validReference = /^[A-Za-z0-9][A-Za-z0-9/_-]{5,63}$/.test(bankReference)

  const handleConfirm = async () => {
    if (submitting.current || !validReference) return
    submitting.current = true
    setLoading(true)
    setError('')
    try {
      await axios.post('/settlements/settle', {
        groupId,
        toUserId: to._id,
        amount,
        ...(transaction.scheduleId ? { scheduleId: transaction.scheduleId } : {}),
        upiIntent: transaction.upiIntent,
        upiReference: bankReference,
        ...(recordSentTransfer && { recordSentTransfer }),
      }, { timeout: 15_000 })
      onConfirm()
    } catch (err) {
      if (['UPI_PAYMENT_CHANGED', 'UPI_CHECK_INVALID'].includes(err.response?.data?.code)) setRecordSentTransfer(true)
      setError(err.response?.data?.message || err.message || 'Something went wrong. Please try again.')
    } finally {
      submitting.current = false
      setLoading(false)
    }
  }

  return (
    <PaymentDialog title="Review payment" className="payment-dialog-review" busy={loading} onClose={onCancel} footer={(
      <>
        {error && <p role="alert" className="payment-review-error">{error}</p>}
        <div className="payment-actions">
          <button type="button" className="ledger-small-button" onClick={onCancel} disabled={loading}>Back to Settle Up</button>
          <button type="button" className="ledger-action ledger-action-primary" onClick={handleConfirm}
            disabled={loading || !validReference}>
            {loading ? 'Recording…' : 'Record payment'}
          </button>
        </div>
      </>
    )}>
      <PaymentSummary name={to.name} amount={amount} />
      <div className="payment-review-next">
        <span className="ledger-tile ledger-orange"><span className="material-symbols-outlined ledger-icon" aria-hidden="true">schedule</span></span>
        <div>
          <h3>Recipient confirmation comes next</h3>
          <p>Record only after your UPI app shows the transfer succeeded. The payment stays pending until the recipient confirms receipt.</p>
        </div>
      </div>
      <label className="settle-field">
        <span>Bank or UPI reference</span>
        <input value={reference} onChange={event => setReference(event.target.value)} disabled={loading}
          autoCapitalize="off" spellCheck={false} maxLength={64} required />
        <small>Find the reference or UTR in your UPI app’s transfer details.</small>
      </label>
      {!recordSentTransfer && !loading && error && (
        <button type="button" className="ledger-small-button" onClick={() => setRecordSentTransfer(true)}>I already sent this transfer</button>
      )}
    </PaymentDialog>
  )
}
