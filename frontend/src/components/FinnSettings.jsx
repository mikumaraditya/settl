import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { detailFields, goalProgressFields, planningFields } from '../utils/finnProfile'
const goalFields = [['title', 'Goal name'], ['target', 'Target (₹)'], ['saved', 'Saved (₹)'], ['months', 'Months remaining']]
const blankGoal = { title: '', target: '', saved: 0, months: 12 }

export default function FinnSettings({ profile, verified, onSave, onClearChats, onClose }) {
  const dialogRef = useRef(null)
  const [draft, setDraft] = useState(profile)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [confirmClearChats, setConfirmClearChats] = useState(false)

  useEffect(() => {
    const dialog = dialogRef.current
    const opener = document.activeElement
    dialog.showModal()
    return () => {
      dialog.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [])

  const update = (key, value) => setDraft(previous => ({ ...previous, [key]: value }))
  const updateField = (key, value) => setDraft(previous => ({ ...previous, details: { ...previous.details, [key]: value } }))
  const updateGoal = (index, key, value) => setDraft(previous => ({
    ...previous, goals: previous.goals.map((goal, i) => i === index ? { ...goal, [key]: value } : goal),
  }))
  const renderProfileFields = fields => fields.map(([key, label, type]) => <label key={key}>{label}
    <input type={type} min={type === 'number' ? 0 : undefined}
      max={key === 'dependents' ? 30 : key === 'debtAnnualRate' ? 100 : type === 'number' ? 1_000_000_000 : undefined}
      maxLength={type === 'text' ? 160 : undefined}
      step={key === 'dependents' ? 1 : type === 'number' ? 0.01 : undefined}
      value={draft.details[key] ?? ''} onChange={event => updateField(key,
        type === 'number' && event.target.value !== '' ? Number(event.target.value) : event.target.value)} />
  </label>)

  async function save(event) {
    event.preventDefault()
    setSaving(true)
    setError('')
    try { await onSave(draft); onClose() } catch (err) {
      setError(err.response?.data?.message || 'Could not save your Finn settings.')
    } finally { setSaving(false) }
  }

  async function clearChats() {
    setSaving(true)
    setError('')
    try { await onClearChats(); onClose() } catch (err) {
      setError(err.response?.data?.message || 'Could not delete your conversations.')
    } finally { setSaving(false) }
  }

  return (
    <dialog className="finn-settings" ref={dialogRef} aria-labelledby="finn-settings-title"
      onCancel={event => { event.preventDefault(); if (!saving) onClose() }}>
      <form onSubmit={save} className="finn-settings-form">
        <header>
          <h2 id="finn-settings-title">Financial profile &amp; privacy</h2>
          <button className="finn-button" type="button" disabled={saving} onClick={onClose}>Close</button>
        </header>
        <div className="finn-settings-body">
          <label className="finn-consent"><input type="checkbox" checked={draft.memory} onChange={event => update('memory', event.target.checked)} />
            <span><strong>Financial memory</strong><small>Let Finn use details and goals you choose to save across chats. Turning this off and saving deletes your saved profile.</small></span>
          </label>
          <label className="finn-consent"><input type="checkbox" checked={draft.ledger && verified} disabled={!verified}
            onChange={event => update('ledger', event.target.checked)} />
            <span><strong>Connect Settl records</strong><small>Allow read-only summaries when you choose to use them for a reply. Finn can’t change your expenses or payments.</small></span>
          </label>
          {!verified && <Link to="/profile?section=verification&returnTo=%2Ffinn">Verify your email in Profile</Link>}
          {draft.memory && <>
            <section aria-labelledby="finn-details">
              <h3 id="finn-details">Financial details</h3>
              <p>Everything here is optional. Clear a field to remove it.</p>
              <div className="finn-settings-grid">{renderProfileFields(detailFields)}</div>
              <details className="finn-planning-details">
                <summary>More planning details</summary>
                <div className="finn-settings-grid">{renderProfileFields(planningFields)}</div>
              </details>
            </section>
            <section aria-labelledby="finn-goals">
              <h3 id="finn-goals">Savings goals</h3>
              {draft.goals.map((goal, index) => <fieldset key={index}>
                <legend>{goal.title || 'New goal'}</legend>
                <div className="finn-settings-grid">
                  {goalFields.map(([key, label]) => <label key={key}>{label}
                    <input required type={key === 'title' ? 'text' : 'number'} value={goal[key]}
                      maxLength={key === 'title' ? 80 : undefined} min={key === 'saved' ? 0 : key === 'months' ? 1 : key === 'target' ? 0.01 : undefined}
                      max={key === 'months' ? 600 : key === 'title' ? undefined : 1_000_000_000}
                      step={key === 'months' ? 1 : key === 'title' ? undefined : 0.01}
                      onChange={event => updateGoal(index, key, key !== 'title' && event.target.value !== '' ? Number(event.target.value) : event.target.value)} />
                  </label>)}
                </div>
                {goal.target > 0 && <label className="finn-progress">Progress
                  <progress max={goal.target} value={Math.min(goal.saved, goal.target)} />
                  <span>{Math.min(100, Math.round(goal.saved * 100 / goal.target))}%</span>
                </label>}
                <details className="finn-planning-details">
                  <summary>Plan and check-in</summary>
                  <div className="finn-settings-grid">
                    {goalProgressFields.map(([key, label, type]) => <label key={key}>{label}
                      <input type={type} value={goal[key] ?? ''}
                        min={type === 'month' ? '2000-01' : type === 'number' ? 0 : undefined}
                        max={type === 'month' ? '2099-12' : type === 'number' ? 1_000_000_000 : undefined}
                        step={type === 'number' ? 0.01 : undefined} maxLength={type === 'text' ? 160 : undefined}
                        onChange={event => updateGoal(index, key, type === 'number' && event.target.value !== '' ? Number(event.target.value) : event.target.value)} />
                    </label>)}
                  </div>
                </details>
                <button className="finn-button" type="button" onClick={() => update('goals', draft.goals.filter((_, i) => i !== index))}>Remove goal</button>
              </fieldset>)}
              <button className="finn-button" type="button" disabled={draft.goals.length >= 8}
                onClick={() => update('goals', [...draft.goals, { ...blankGoal }])}>Add a goal</button>
              <button className="finn-button" type="button" onClick={() => setDraft(previous => ({ ...previous, details: {}, goals: [] }))}>Clear saved details and goals</button>
            </section>
          </>}
          <section aria-labelledby="finn-chat-privacy">
            <h3 id="finn-chat-privacy">Conversation history</h3>
            <p>Chats are saved in Settl independently of financial memory. Your messages and any data you choose to share are sent to Google Gemini to generate replies.</p>
            {confirmClearChats ? <div className="finn-inline" role="group" aria-label="Confirm deletion">
              <span>Delete all Finn conversations from Settl?</span>
              <button className="finn-button finn-danger" type="button" disabled={saving} onClick={clearChats}>Delete all</button>
              <button className="finn-button" type="button" disabled={saving} onClick={() => setConfirmClearChats(false)}>Cancel</button>
            </div> : <button className="finn-button finn-danger" type="button" onClick={() => setConfirmClearChats(true)}>Clear conversation history</button>}
          </section>
          {error && <p className="finn-error" role="alert">{error}</p>}
        </div>
        <footer><button className="finn-button finn-primary" type="submit" disabled={saving}>{saving ? 'Working…' : 'Save settings'}</button></footer>
      </form>
    </dialog>
  )
}
