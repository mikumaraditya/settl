import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import axios from '../api/axios'
import Navbar from '../components/Navbar'
import { Skeleton } from '../components/LoadingSkeleton'
import { useAuth } from '../context/AuthContext'
import './Groups.css'

const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 2 })

const groupIcon = (name = '') => {
  const value = name.toLowerCase()
  if (/trip|travel|goa|holiday/.test(value)) return 'flight_takeoff'
  if (/home|flat|room|rent|hostel/.test(value)) return 'apartment'
  if (/food|dinner|lunch|party/.test(value)) return 'restaurant'
  if (/college|class|campus/.test(value)) return 'school'
  return 'groups'
}

function GroupsIcon({ children }) {
  return <span className="material-symbols-outlined" aria-hidden="true">{children}</span>
}

function GroupsDialog({ title, onClose, busy = false, children }) {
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
    <dialog ref={dialogRef} className="groups-dialog" aria-labelledby={titleId} onCancel={event => {
      event.preventDefault()
      if (!busy) onClose()
    }}>
      <header className="groups-dialog-header">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="groups-close" onClick={onClose} aria-label="Close dialog" disabled={busy}>
          <GroupsIcon>close</GroupsIcon>
        </button>
      </header>
      {children}
    </dialog>
  )
}

function GroupCard({ group, balance, userId }) {
  const members = group.members || []
  const isAdmin = members.some(member => (member.user?._id || member.user) === userId && member.role === 'admin')
  const visibleMembers = members.filter(member => member.user?.name?.trim()).slice(0, 3)
  return (
    <li>
      <Link className="groups-card" to={`/group/${group._id}`}>
        <div className="groups-card-header">
          <span className="groups-tile"><GroupsIcon>{groupIcon(group.name)}</GroupsIcon></span>
          <div className="groups-card-title">
            <h2>{group.name}</h2>
            {isAdmin && <p>Group admin</p>}
          </div>
          <GroupsIcon>arrow_outward</GroupsIcon>
        </div>
        {group.description && <p className="groups-description">{group.description}</p>}
        <div className="groups-members">
          {visibleMembers.length > 0 && (
            <span className="groups-avatars" aria-hidden="true">
              {visibleMembers.map(member => <span key={member.user._id}>{Array.from(member.user.name.trim())[0].toUpperCase()}</span>)}
            </span>
          )}
          <span>{members.length} {members.length === 1 ? 'member' : 'members'}</span>
        </div>
        <div className="groups-card-footer">
          {group.isDeleting ? (
            <p>Deletion pending · Open to resume</p>
          ) : balance === undefined ? (
            <div role="status"><span className="sr-only">Checking balance…</span><Skeleton className="loading-line loading-short" /></div>
          ) : balance === null ? (
            <p>Balance unavailable</p>
          ) : balance.pay || balance.receive ? (
            <dl className="groups-balances">
              {balance.receive > 0 && <div><dt>To receive</dt><dd>{money.format(balance.receive / 100)}</dd></div>}
              {balance.pay > 0 && <div><dt>To pay</dt><dd>{money.format(balance.pay / 100)}</dd></div>}
            </dl>
          ) : (
            <p className="groups-settled"><GroupsIcon>check_circle</GroupsIcon> All settled</p>
          )}
        </div>
      </Link>
    </li>
  )
}

export default function Groups() {
  const { user } = useAuth()
  const userId = user?._id
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const [groups, setGroups] = useState([])
  const [balances, setBalances] = useState({})
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [activeDialog, setActiveDialog] = useState(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [creating, setCreating] = useState(false)
  const createRequestInFlightRef = useRef(false)
  const createRequestKeysRef = useRef(new Map())
  const [loadError, setLoadError] = useState('')
  const [createError, setCreateError] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [refresh, setRefresh] = useState(0)

  const loadGroups = useCallback(async (signal) => {
    setLoading(true)
    setLoadError('')
    try {
      const { data } = await axios.get('/groups', { signal })
      if (signal.aborted) return
      setGroups(data)
      setBalances({})
      setLoading(false)
      await Promise.all(data.map(async group => {
        if (group.isDeleting) return
        let balance = null
        try {
          const { data: summary } = await axios.get(`/settlements/simplify/${group._id}`, { signal })
          let pay = 0
          let receive = 0
          for (const payment of summary.transactions || []) {
            const amount = Math.round(Number(payment.amount || 0) * 100)
            if (payment.from?._id === userId) pay += amount
            if (payment.to?._id === userId) receive += amount
          }
          balance = { pay, receive }
        } catch {
          // Do not present a failed balance request as a settled group.
        }
        if (!signal.aborted) setBalances(previous => ({ ...previous, [group._id]: balance }))
      }))
    } catch (err) {
      if (!signal.aborted) setLoadError(err.response?.data?.message || 'We could not load your groups. Please try again.')
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [userId])

  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => loadGroups(controller.signal), 0)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [loadGroups, refresh])

  useEffect(() => {
    if (searchParams.get('create') !== '1') return undefined
    const timer = window.setTimeout(() => {
      setActiveDialog('create')
      const next = new URLSearchParams(searchParams)
      next.delete('create')
      setSearchParams(next, { replace: true })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [searchParams, setSearchParams])

  const query = search.trim().toLowerCase()
  const visibleGroups = query ? groups.filter(group => `${group.name} ${group.description || ''}`.toLowerCase().includes(query)) : groups

  const copyEmail = async () => {
    try {
      await navigator.clipboard.writeText(user.email)
      setCopyStatus('Email copied.')
    } catch {
      setCopyStatus('Select and copy the email address above.')
    }
  }

  const handleCreate = async (event) => {
    event.preventDefault()
    if (createRequestInFlightRef.current) return
    const cleanName = name.trim()
    const cleanDescription = description.trim()
    if (!cleanName) {
      setCreateError('Enter a group name before creating the group.')
      return
    }
    if (cleanName.length > 80 || cleanDescription.length > 280) {
      setCreateError('Group names can contain up to 80 characters and descriptions up to 280 characters.')
      return
    }
    createRequestInFlightRef.current = true
    setCreating(true)
    setCreateError('')
    const intent = JSON.stringify({ name: cleanName, description: cleanDescription })
    let idempotencyKey = createRequestKeysRef.current.get(intent)
    if (!idempotencyKey) {
      idempotencyKey = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `group-${Date.now()}-${Math.random().toString(36).slice(2)}`
      createRequestKeysRef.current.set(intent, idempotencyKey)
    }
    try {
      const { data } = await axios.post('/groups', { name: cleanName, description: cleanDescription }, {
        headers: { 'Idempotency-Key': idempotencyKey },
      })
      createRequestKeysRef.current.delete(intent)
      setActiveDialog(null)
      setName('')
      setDescription('')
      navigate(`/group/${data._id}`)
    } catch (err) {
      // Keep the same key for network/server failures: the group may already
      // exist even though the client never received its successful response.
      if (err.response?.status && err.response.status < 500) {
        createRequestKeysRef.current.delete(intent)
      }
      setCreateError(err.response?.data?.message || 'We could not create this group. Check your connection and try again.')
    } finally {
      createRequestInFlightRef.current = false
      setCreating(false)
    }
  }

  const closeDialog = () => setActiveDialog(null)

  return (
    <div className="app-page groups-page min-h-screen pt-14 pb-20 md:pt-0 md:pb-0 md:pl-64">
      <Navbar />

      <main className="groups-main">
        <header className="groups-header">
          <div className="groups-header-copy">
            <h1>Groups</h1>
            <p>Open a group to manage its expenses and members.</p>
          </div>
          <div className="groups-actions">
            <button type="button" className="groups-button" onClick={() => { setCopyStatus(''); setActiveDialog('join') }}>
              <GroupsIcon>person_add</GroupsIcon> Join a group
            </button>
            <button type="button" className="groups-button groups-button-primary" onClick={() => { setCreateError(''); setActiveDialog('create') }}>
              <GroupsIcon>add</GroupsIcon> Create group
            </button>
          </div>
        </header>

        <section aria-label="Your groups" aria-busy={loading}>
          {groups.length > 0 && (
            <div className="groups-toolbar">
              <label className="groups-search">
                <GroupsIcon>search</GroupsIcon>
                <span className="sr-only">Search groups</span>
                <input type="search" placeholder="Search by name or description" value={search} onChange={event => setSearch(event.target.value)} />
              </label>
              <p className="groups-result-count" role="status">
                {query ? visibleGroups.length + ' of ' + groups.length : groups.length} {groups.length === 1 ? 'group' : 'groups'}
              </p>
            </div>
          )}

          {loadError && (
            <div className="groups-load-error" role="alert">
              <p>{loadError}</p>
              <button type="button" className="groups-button" onClick={() => setRefresh(previous => previous + 1)}>Retry</button>
            </div>
          )}

          {loading ? (
            <div role="status">
              <span className="sr-only">Loading groups…</span>
              <ul className="groups-grid" aria-hidden="true">
                {[0, 1, 2].map(index => (
                  <li key={index} className="groups-skeleton">
                    <Skeleton className="loading-tile" />
                    <Skeleton className="loading-line" />
                    <Skeleton className="loading-line loading-short" />
                  </li>
                ))}
              </ul>
            </div>
          ) : visibleGroups.length > 0 ? (
            <ul className="groups-grid">
              {visibleGroups.map(group => <GroupCard key={group._id} group={group} balance={balances[group._id]} userId={userId} />)}
            </ul>
          ) : !loadError && (
            <div className="groups-empty">
              <span className="groups-tile"><GroupsIcon>{query ? 'search_off' : 'groups'}</GroupsIcon></span>
              <h2>{query ? 'No matching groups' : 'No groups yet'}</h2>
              <p>{query ? 'Try a different name or description.' : 'Create a group or ask an admin to add you to one.'}</p>
              {query && <button type="button" className="groups-button" onClick={() => setSearch('')}>Clear search</button>}
            </div>
          )}
        </section>

        {activeDialog === 'create' && (
          <GroupsDialog title="Create a group" busy={creating} onClose={closeDialog}>
            <form onSubmit={handleCreate} className="groups-form" aria-busy={creating}>
              <div className="groups-field">
                <label htmlFor="new-group-name">Group name</label>
                <input id="new-group-name" autoFocus value={name} onChange={event => { setName(event.target.value); setCreateError('') }}
                  placeholder="e.g. Weekend trip" required maxLength={80} />
              </div>
              <div className="groups-field">
                <label htmlFor="new-group-description">Description <span>(optional)</span></label>
                <textarea id="new-group-description" value={description} onChange={event => { setDescription(event.target.value); setCreateError('') }}
                  placeholder="What is this group for?" rows={3} maxLength={280} />
              </div>
              {createError && <p className="groups-form-error" role="alert">{createError}</p>}
              <div className="groups-actions groups-dialog-actions">
                <button type="button" className="groups-button" onClick={closeDialog} disabled={creating}>Cancel</button>
                <button type="submit" className="groups-button groups-button-primary" disabled={creating || !name.trim()}>
                  {creating ? 'Creating…' : 'Create group'}
                </button>
              </div>
            </form>
          </GroupsDialog>
        )}

        {activeDialog === 'join' && (
          <GroupsDialog title="Join a group" onClose={closeDialog}>
            <div className="groups-form">
              <p className="groups-join-intro">Ask a group admin to add this email from their group’s Members section.</p>
              <div className="groups-email">
                <p>Your Settl email</p>
                <strong>{user?.email}</strong>
              </div>
              {copyStatus && <p className="groups-join-intro" role="status">{copyStatus}</p>}
              <div className="groups-actions groups-dialog-actions">
                <button type="button" className="groups-button" onClick={() => { closeDialog(); setRefresh(previous => previous + 1) }}>Refresh groups</button>
                <button type="button" className="groups-button groups-button-primary" onClick={copyEmail} disabled={!user?.email}>
                  <GroupsIcon>content_copy</GroupsIcon> Copy email
                </button>
              </div>
            </div>
          </GroupsDialog>
        )}
      </main>
    </div>
  )
}
