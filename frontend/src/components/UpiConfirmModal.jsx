import { useState } from 'react'
import PaymentDialog from './PaymentDialog'

function UpiReview({ upiId, onConfirm, onCancel, confirmLabel }) {
  const [checked, setChecked] = useState(false)

  return (
    <PaymentDialog
      title="Confirm your UPI ID"
      className="payment-dialog-upi-id"
      onClose={onCancel}
      dismissOnBackdrop
      footer={
        <div className="payment-actions">
          <button type="button" className="ledger-small-button" onClick={onCancel}>Go back</button>
          <button type="button" className="ledger-action ledger-action-primary" onClick={onConfirm} disabled={!checked}>{confirmLabel}</button>
        </div>
      }
    >
      <dl className="upi-id-review-value">
        <dt>UPI ID</dt>
        <dd>{upiId}</dd>
      </dl>
      <p className="upi-id-review-copy">Group members use this ID to pay you. Settl cannot verify who owns it or reverse a payment sent to the wrong ID.</p>
      <label className="upi-id-review-check">
        <input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />
        <span>I’ve checked that this UPI ID is correct and belongs to me.</span>
      </label>
    </PaymentDialog>
  )
}

export default function UpiConfirmModal({ open, confirmLabel = 'Confirm and save', ...props }) {
  return open ? <UpiReview {...props} confirmLabel={confirmLabel} /> : null
}
