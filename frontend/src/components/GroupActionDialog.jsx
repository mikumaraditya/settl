import { useEffect, useId, useRef } from 'react'

export default function GroupActionDialog({
  title, icon, error, busy, onClose, action, destructive = false, children,
}) {
  const dialogRef = useRef(null)
  const titleId = useId()
  const confirm = Boolean(action.onClick)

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
      className="group-action-dialog"
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-busy={busy}
      onCancel={event => {
        event.preventDefault()
        if (!busy) onClose()
      }}
      onClick={event => {
        if (!confirm && !busy && event.target === event.currentTarget) onClose()
      }}
    >
      <form className="group-action-content" onSubmit={action.onSubmit}>
        <header className="group-action-heading">
          <span className={`group-action-icon${destructive ? ' group-action-icon-danger' : ''}`}>
            <span className="material-symbols-outlined" aria-hidden="true">{icon}</span>
          </span>
          <h2 id={titleId}>{title}</h2>
          {!confirm && (
            <button type="button" className="ledger-small-button group-action-close" aria-label="Close dialog" disabled={busy} onClick={onClose}>
              <span className="material-symbols-outlined ledger-icon" aria-hidden="true">close</span>
            </button>
          )}
        </header>
        <div className="group-action-body">{children}</div>
        {error && <p className="group-action-error" role="alert">{error}</p>}
        <footer className="group-action-footer">
          <button type="button" className="ledger-small-button" disabled={busy} onClick={onClose}>Cancel</button>
          <button
            type={confirm ? 'button' : 'submit'}
            className={`ledger-action ledger-action-primary${destructive ? ' group-action-destructive' : ''}`}
            disabled={busy || action.disabled}
            onClick={action.onClick}
          >
            {busy ? action.pendingLabel : action.label}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
