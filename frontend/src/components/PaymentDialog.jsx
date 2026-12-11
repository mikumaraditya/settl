import { useEffect, useId, useRef } from 'react'
import './PaymentDialog.css'

const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0 })

export function PaymentSummary({ name, nameLabel = 'Recipient', amount, reference }) {
  return (
    <dl className="ledger-balance payment-summary">
      <div className="payment-summary-recipient"><dt>{nameLabel}</dt><dd>{name}</dd></div>
      <div className="payment-summary-total"><dt>Amount</dt><dd className="payment-amount">{currency.format(amount)}</dd></div>
      {reference && <div className="payment-summary-reference"><dt>UPI reference</dt><dd>{reference}</dd></div>}
    </dl>
  )
}

export default function PaymentDialog({ title, onClose, busy = false, wide = false, dismissOnBackdrop = false, className = '', footer, children }) {
  const titleId = useId()
  const dialogRef = useRef(null)
  useEffect(() => {
    const dialog = dialogRef.current
    const opener = document.activeElement
    dialog.showModal()
    return () => {
      dialog.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [])

  return (
    <dialog
      ref={dialogRef}
      className={['payment-dialog', wide && 'payment-dialog-wide', className].filter(Boolean).join(' ')}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault()
        if (!busy) onClose()
      }}
      onClick={event => {
        if (dismissOnBackdrop && !busy && event.target === event.currentTarget) onClose()
      }}
    >
      <div className="payment-heading">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="ledger-small-button payment-close" aria-label="Close dialog" disabled={busy} onClick={onClose}>
          <span className="material-symbols-outlined ledger-icon" aria-hidden="true">close</span>
        </button>
      </div>
      <div className="payment-dialog-body">{children}</div>
      <footer className="payment-dialog-footer">{footer}</footer>
    </dialog>
  )
}
