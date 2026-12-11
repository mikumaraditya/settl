import { useEffect, useRef } from 'react'
import { allocatePercentageShares } from '../utils/expenseSplit'
import './ExpenseFormDialog.css'

const categories = {
  food: 'Food', travel: 'Travel', shopping: 'Shopping', rent: 'Rent', entertainment: 'Entertainment',
  fuel: 'Fuel', groceries: 'Groceries', medical: 'Medical', other: 'Other',
}

const methods = {
  equal: { label: 'Equal', hint: 'Split the total evenly among the selected members.' },
  percentage: { label: 'Percentage', hint: 'Adjust a share and Settl will rebalance the other percentages.' },
  exact: { label: 'Exact amount', hint: 'Enter each share. Settl fills in the remainder for the last selected member.' },
}

const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })
const percent = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })

function getShares(amount, method, memberIds, percentages, exactAmounts) {
  if (!amount || !memberIds.length) return new Map()
  let amounts
  if (method === 'exact') {
    amounts = memberIds.map(id => Math.round((Number(exactAmounts[id]) || 0) * 100))
  } else if (method === 'percentage') {
    amounts = allocatePercentageShares(amount, memberIds.map(id => Number(percentages[id]) || 0))
  } else {
    const share = Math.floor(amount / memberIds.length)
    const remainder = amount % memberIds.length
    amounts = memberIds.map((_, index) => share + (index < remainder ? 1 : 0))
  }
  return new Map(memberIds.map((id, index) => [id, amounts[index]]))
}

export default function ExpenseFormDialog({ groupName, members, userId, draft, memberIds, percentages, exactAmounts,
  isEditing, pendingSave, saving, error, onDraftChange, onMemberChange, onPercentageChange, onExactChange, onSubmit, onClose }) {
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

  const roundedAmount = Math.round(Number(draft.amount) * 100)
  const totalPaise = Number.isSafeInteger(roundedAmount) && roundedAmount > 0 ? roundedAmount : 0
  const shares = getShares(totalPaise, draft.splitType, memberIds, percentages, exactAmounts)
  const canShowShares = totalPaise > 0 && memberIds.length > 0
  const assignedPaise = [...shares.values()].reduce((sum, share) => sum + share, 0)
  const remaining = totalPaise - assignedPaise

  return (
    <dialog ref={dialogRef} className="expense-dialog" aria-labelledby="expense-dialog-title"
      onCancel={event => { event.preventDefault(); onClose() }}>
      <form className="expense-form" onSubmit={onSubmit} aria-busy={saving}>
        <header className="expense-form-header">
          <div>
            <h2 id="expense-dialog-title">{isEditing ? 'Edit expense' : 'Add expense'}</h2>
            <p>{groupName}</p>
          </div>
          <button type="button" className="expense-form-close" onClick={onClose} aria-label="Close expense form" disabled={saving}>
            <span className="material-symbols-outlined" aria-hidden="true">close</span>
          </button>
        </header>

        <div className="expense-form-body">
          <fieldset className="expense-form-details" disabled={saving || pendingSave}>
            <legend>Expense details</legend>
            <label className="expense-form-field" htmlFor="expense-description">
              <span>Description</span>
              <input id="expense-description" placeholder="e.g. Dinner" value={draft.description} required maxLength={120}
                pattern={'.*\\S.*'} onInvalid={event => event.target.setCustomValidity('Expense description is required')}
                onChange={event => {
                  event.target.setCustomValidity('')
                  onDraftChange('description', event.target.value)
                }} />
            </label>
            <label className="expense-form-field" htmlFor="expense-amount">
              <span>Amount</span>
              <span className="expense-form-money">
                <span aria-hidden="true">₹</span>
                <input id="expense-amount" aria-label="Amount in Indian rupees" type="number" inputMode="decimal"
                  min="0.01" step="0.01" placeholder="0.00" value={draft.amount} required
                  onChange={event => onDraftChange('amount', event.target.value)} />
              </span>
            </label>
            <label className="expense-form-field" htmlFor="expense-category">
              <span>Category</span>
              <select id="expense-category" value={draft.category} onChange={event => onDraftChange('category', event.target.value)}>
                {Object.entries(categories).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
              </select>
            </label>
          </fieldset>

          <fieldset className="expense-form-split" disabled={saving || pendingSave}>
            <legend>Split with</legend>
            <div className="expense-form-methods" role="group" aria-label="Split method">
              {Object.entries(methods).map(([value, { label }]) => (
                <button key={value} type="button" aria-pressed={draft.splitType === value}
                  onClick={() => onDraftChange('splitType', value)}>{label}</button>
              ))}
            </div>
            <p className="expense-form-hint">{methods[draft.splitType]?.hint}</p>

            <div className="expense-form-participants">
              <h3>Participants</h3>
              <p>{memberIds.length} selected</p>
            </div>
            <ul className="expense-form-members" aria-label="Group members">
              {members.map(({ user: person }) => {
                if (!person?._id) return null
                const id = person._id
                const name = id === userId ? 'You' : person.name || 'Group member'
                const selected = memberIds.includes(id)
                const isRemainder = memberIds.at(-1) === id
                const percentage = Number(percentages[id]) || 0
                const share = shares.get(id)
                return (
                  <li className="expense-form-member" key={id}>
                    <div className="expense-form-member-row">
                      <label>
                        <input type="checkbox" checked={selected}
                          disabled={selected ? memberIds.length === 1 : id !== userId && person.isEmailVerified === false}
                          onChange={event => onMemberChange(id, event.target.checked)} />
                        <span>{name}{id !== userId && person.isEmailVerified === false ? ' (email unverified)' : ''}</span>
                      </label>
                      {selected && canShowShares && <output>{money.format(share / 100)}</output>}
                    </div>
                    {selected && draft.splitType === 'percentage' && (
                      <div className="expense-form-percentage">
                        <input type="range" min="1" max={Math.max(1, 101 - memberIds.length)} step="1" value={percentage}
                          aria-label={`${name} percentage`} disabled={memberIds.length === 1}
                          onChange={event => onPercentageChange(id, event.target.value)} />
                        <span>{percent.format(percentage)}%</span>
                      </div>
                    )}
                    {selected && draft.splitType === 'exact' && (
                      <div className="expense-form-exact">
                        <span className="expense-form-money">
                          <span aria-hidden="true">₹</span>
                          <input type="number" inputMode="decimal" min="0.01" step="0.01" placeholder="0.00"
                            aria-label={`${name} exact amount in Indian rupees`} value={exactAmounts[id] || ''}
                            onChange={event => onExactChange(id, event.target.value)} />
                        </span>
                        {isRemainder && <span className="expense-form-hint">Remainder</span>}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
            {!memberIds.length && <p className="expense-form-hint">Select at least one participant.</p>}
            {draft.splitType === 'exact' && canShowShares && (remaining !== 0 || [...shares.values()].some(share => share <= 0)) && (
              <p className="expense-form-hint">{remaining > 0 ? `${money.format(remaining / 100)} left to split.`
                : remaining < 0 ? `Split exceeds the total by ${money.format(-remaining / 100)}.`
                  : 'Each selected member needs at least ₹0.01.'}</p>
            )}
          </fieldset>
        </div>

        <footer className="expense-form-footer">
          {pendingSave && !saving && <p className="expense-form-hint">The last save hasn’t been confirmed. Retry it to check whether it went through.</p>}
          {error && <p className="expense-form-error" role="alert">{error}</p>}
          <div className="expense-form-actions">
            <p>Expense total <strong>{totalPaise ? money.format(totalPaise / 100) : '—'}</strong></p>
            <button type="button" onClick={onClose} disabled={saving}>{pendingSave ? 'Back to group' : 'Cancel'}</button>
            <button type="submit" className="expense-form-submit" disabled={saving || (!pendingSave && !memberIds.length)}>
              {saving ? 'Saving…' : pendingSave ? 'Retry save' : isEditing ? 'Update expense' : 'Save expense'}
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  )
}
