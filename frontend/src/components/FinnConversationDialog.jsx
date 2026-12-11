import { useEffect, useId, useRef, useState } from 'react'

export default function FinnConversationDialog({ action, onConfirm, onClose }) {
  const modalRef = useRef(null)
  const focusRef = useRef(null)
  const titleId = useId()
  const [title, setTitle] = useState(action.item.title)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const rename = action.type === 'rename'

  useEffect(() => {
    const modal = modalRef.current
    const fallback = modal.closest('.finn-content')?.querySelector('.finn-history-toggle')
    modal.showModal()
    focusRef.current?.focus()
    if (rename) focusRef.current?.select()
    return () => {
      modal.close()
      const target = action.opener?.isConnected ? action.opener : fallback
      if (target?.isConnected) target.focus()
    }
  }, [action.opener, rename])

  async function submit(event) {
    event.preventDefault()
    setSaving(true)
    setError('')
    try {
      await onConfirm(title.trim())
      onClose()
    } catch (err) {
      setError(err.response?.data?.message || 'Could not update this chat. Try again.')
    } finally {
      setSaving(false)
    }
  }

  return <dialog ref={modalRef} className="finn-settings finn-conversation-dialog" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (!saving) onClose() }}>
    <form className="finn-settings-form" onSubmit={submit}>
      <header><h2 id={titleId}>{rename ? 'Rename chat' : 'Delete chat'}</h2></header>
      <div className="finn-settings-body">
        {rename ? <label>Chat title
          <input ref={focusRef} value={title} onChange={event => setTitle(event.target.value)} maxLength={62} required disabled={saving} />
        </label> : <p>Delete <strong>{action.item.title}</strong> and its messages from Settl?</p>}
        {error && <p role="alert" className="finn-error">{error}</p>}
      </div>
      <footer>
        <button className="finn-button" type="button" ref={rename ? undefined : focusRef} disabled={saving} onClick={onClose}>Cancel</button>
        <button className={'finn-button ' + (rename ? 'finn-primary' : 'finn-danger')} type="submit"
          disabled={saving || (rename && !title.trim())}>{saving ? 'Working…' : rename ? 'Save title' : 'Delete chat'}</button>
      </footer>
    </form>
  </dialog>
}
