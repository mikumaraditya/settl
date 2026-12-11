import { useEffect, useId, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import PaymentDialog, { PaymentSummary } from './PaymentDialog'
import axios from '../api/axios'

const paymentUri = ({ to, amount }) =>
  `upi://pay?pa=${encodeURIComponent(to.upiId)}&pn=${encodeURIComponent(to.name)}&am=${amount}&cu=INR&tn=${encodeURIComponent('Settling on Settl')}`

export default function UPIPaymentModal({ groupId, transaction, validationVersion, onClose, onPrepared, onPaymentInitiated }) {
  const { to, amount } = transaction

  const [copied, setCopied]       = useState(false)
  const [copyError, setCopyError] = useState('')
  const [checked, setChecked] = useState(null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState('')
  const transferHeadingId = useId()

  useEffect(() => {
    if (!checked) return
    const invalidate = () => setChecked(null)
    const timer = window.setTimeout(invalidate, 20_000)
    document.addEventListener('visibilitychange', invalidate)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', invalidate)
    }
  }, [checked])

  const upiUri = checked && checked.version === validationVersion ? paymentUri(transaction) : null

  async function checkPayment(openApp = false) {
    setChecking(true)
    setChecked(null)
    setCheckError('')
    setCopied(false)
    setCopyError('')
    try {
      const { data } = await axios.post('/settlements/prepare-upi', {
        groupId, toUserId: to._id, amount,
        ...(transaction.scheduleId && { scheduleId: transaction.scheduleId }),
        ...(transaction.upiIntent && { upiIntent: transaction.upiIntent }),
      }, { timeout: 10_000 })
      onPrepared(data)
      if (!document.hidden) {
        setChecked({ version: validationVersion })
        if (openApp) window.location.href = paymentUri(data)
      }
    } catch (error) {
      setCheckError(error.response?.data?.message || 'Could not recheck this payment. Try again before paying.')
    } finally {
      setChecking(false)
    }
  }

  // ── Copy UPI ID to clipboard ─────────────────────────────────────────────
  const handleCopy = async () => {
    setCopyError('')
    setCopied(false)

    if (!navigator.clipboard?.writeText) {
      setCopyError('Clipboard access is unavailable. Select the UPI ID and copy it manually.')
      return
    }

    try {
      await navigator.clipboard.writeText(to.upiId)
      setCopied(true)
    } catch {
      setCopyError('Could not copy automatically. Select the UPI ID and copy it manually.')
    }
  }

  return (
    <PaymentDialog title="Pay via UPI" className="payment-dialog-upi" onClose={onClose} busy={checking} wide footer={(
      <div className="payment-actions">
        <button type="button" className="ledger-small-button" disabled={checking} onClick={onClose}>Back to Settle Up</button>
        <button type="button" className="ledger-action ledger-action-primary" disabled={checking || !transaction.upiIntent} onClick={onPaymentInitiated}>Continue after paying</button>
      </div>
    )}>
      <PaymentSummary name={to.name} amount={amount} />
      <div className="payment-actions">
        <button type="button" className="ledger-small-button" disabled={checking} onClick={() => checkPayment()}>
          {checking ? 'Checking…' : 'Check payment details'}
        </button>
      </div>
      {checkError && <p role="alert" className="payment-error">{checkError}</p>}
      {!upiUri && !checkError && <p className="ledger-muted">Check the current amount and UPI ID to open your UPI app or show the QR code.</p>}
      {upiUri && <div className="payment-layout">
        <section className="payment-transfer" aria-labelledby={transferHeadingId}>
          <div className="payment-on-device">
            <span className="ledger-tile ledger-green"><span className="material-symbols-outlined ledger-icon" aria-hidden="true">smartphone</span></span>
            <h3 id={transferHeadingId}>Pay on this device</h3>
            <button type="button" className="ledger-action payment-app-button" onClick={() => checkPayment(true)}>
              Open UPI app <span className="material-symbols-outlined ledger-icon" aria-hidden="true">open_in_new</span>
            </button>
          </div>
          <div className="payment-reference">
            <dl><dt>Recipient’s UPI ID</dt><dd>{to.upiId}</dd></dl>
            <button type="button" className="ledger-small-button payment-copy" onClick={handleCopy}>
              <span className="material-symbols-outlined ledger-icon" aria-hidden="true">content_copy</span>
              Copy UPI ID
            </button>
            {copied && <span role="status" className="ledger-muted">UPI ID copied</span>}
          </div>
          {copyError && <p role="alert" className="payment-error">{copyError}</p>}
        </section>
        <figure className="payment-qr">
          <figcaption>Scan with a UPI app</figcaption>
          <div className="payment-qr-code">
            <QRCodeSVG
              title="UPI payment QR code"
              value={upiUri}
              size={224}
              bgColor="#ffffff"
              fgColor="#0a0f1d"
              level="M"
              marginSize={4}
            />
          </div>
        </figure>
      </div>}
    </PaymentDialog>
  )
}
