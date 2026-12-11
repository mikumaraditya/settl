import { useEffect, useId, useRef, useState } from 'react'
import './FinnHistory.css'

function groupConversations(conversations) {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const week = new Date(today)
  week.setDate(today.getDate() - 7)
  const groups = [
    ['Today', []], ['Yesterday', []], ['Previous 7 Days', []], ['Older', []],
  ]
  for (const item of conversations) {
    const updated = new Date(item.updatedAt)
    groups[updated >= today ? 0 : updated >= yesterday ? 1 : updated >= week ? 2 : 3][1].push(item)
  }
  return groups
}

function Icon({ children }) {
  return <span className="material-symbols-outlined" aria-hidden="true">{children}</span>
}

function ChatList({ items, currentId, loading, loadError, busy, replying, onSelect, onAction }) {
  const [activeMenu, setActiveMenu] = useState('')
  const actionsRef = useRef(null)
  const triggerRef = useRef(null)
  const listRef = useRef(null)
  const menuId = useId()

  useEffect(() => {
    if (!activeMenu) return
    function dismiss(event) {
      if (!actionsRef.current?.contains(event.target)) setActiveMenu('')
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [activeMenu])

  function keyDown(event) {
    if (event.key === 'Escape' && activeMenu) {
      event.preventDefault()
      event.stopPropagation()
      setActiveMenu('')
      triggerRef.current?.focus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || busy) return
    if (event.target.closest('.finn-history-actions')) return
    const rows = [...listRef.current.querySelectorAll('.finn-history-entry')]
    if (!rows.length) return
    event.preventDefault()
    const current = rows.indexOf(document.activeElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : event.key === 'ArrowUp' ? Math.max(0, current < 0 ? rows.length - 1 : current - 1)
        : Math.min(rows.length - 1, current + 1)
    rows[next]?.focus()
  }

  function manage(type, item) {
    setActiveMenu('')
    onAction(type, item, triggerRef.current)
  }

  return <div className="finn-history-scroll" ref={listRef} tabIndex={-1} onKeyDown={keyDown}>
    {loading && <p className="finn-history-note" role="status">Loading conversations…</p>}
    {loadError && <p className="finn-history-note">Conversation history is unavailable. Refresh Settl to try again.</p>}
    {!loading && !loadError && !items.length && <div className="finn-history-empty">
      <Icon>chat_bubble_outline</Icon><p>No conversations yet</p><small>Your saved chats will appear here.</small>
    </div>}
    {replying && <p className="finn-history-note" role="status">Finn is replying. You can switch chats when it finishes.</p>}
    {groupConversations(items).map(([label, conversations]) => conversations.length > 0 && <section className="finn-history-group"
      aria-label={label} key={label}>
      <h4>{label}</h4>
      <ul>{conversations.map(item => {
        const menuOpen = activeMenu === item.id && !busy
        return <li key={item.id} className="finn-history-item" data-current={item.id === currentId || undefined}>
          <div className="finn-history-row">
            <button type="button" className="finn-history-entry" aria-current={item.id === currentId ? 'true' : undefined}
              disabled={busy} title={item.title} onClick={() => { setActiveMenu(''); onSelect(item.id) }}>
              <Icon>chat_bubble_outline</Icon><span>{item.title}</span>
            </button>
            <div className="finn-history-actions" ref={menuOpen ? actionsRef : null}>
              <button className="finn-button finn-history-more" type="button" disabled={busy}
                aria-label={'Actions for ' + item.title} title="Conversation actions" aria-expanded={menuOpen}
                aria-controls={menuOpen ? menuId : undefined} onClick={event => {
                  triggerRef.current = event.currentTarget
                  setActiveMenu(menuOpen ? '' : item.id)
                }}>
                <Icon>more_horiz</Icon>
              </button>
              {menuOpen && <div className="finn-history-options" id={menuId} role="group" aria-label="Conversation actions">
                <button type="button" onClick={() => manage('rename', item)}><Icon>edit</Icon> Rename</button>
                <button type="button" className="finn-danger" onClick={() => manage('delete', item)}><Icon>delete</Icon> Delete</button>
              </div>}
            </div>
          </div>
        </li>
      })}</ul>
    </section>)}
  </div>
}

const mobileQuery = '(max-width: 767px), (max-height: 450px)'

export default function FinnHistory({ expanded, visible, items, currentId, loading, loadError, busy, replying,
  onNew, onSelect, onAction, onPrivacy, children }) {
  const [mobile, setMobile] = useState(() => window.matchMedia(mobileQuery).matches)
  const [collapsed, setCollapsed] = useState(false)
  const [openOverlay, setOpenOverlay] = useState('')
  const historyRef = useRef(null)
  const toggleRef = useRef(null)
  const rootRef = useRef(null)
  const id = useId()
  const titleId = useId()
  const sidebar = expanded && !mobile
  const overlayMode = mobile ? 'drawer' : 'popover'
  const overlay = visible && !sidebar && openOverlay === overlayMode
  const shown = sidebar ? !collapsed : overlay

  useEffect(() => {
    const media = window.matchMedia(mobileQuery)
    const sync = () => setMobile(media.matches)
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])

  useEffect(() => {
    if (!overlay) return
    historyRef.current?.querySelector('.finn-history-scroll')?.focus({ preventScroll: true })
    function dismiss(event) {
      const target = event.target
      if (!(target instanceof Element) || historyRef.current?.contains(target) || toggleRef.current?.contains(target)) return
      const dialog = target.closest('dialog')
      if (!dialog || dialog === rootRef.current?.closest('dialog')) setOpenOverlay('')
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [overlay])

  function closeOverlay(restoreFocus) {
    setOpenOverlay('')
    if (restoreFocus) toggleRef.current?.focus()
  }

  function start() {
    if (overlay) closeOverlay(false)
    onNew()
  }

  const newChat = <button className="finn-button finn-new-chat" type="button" disabled={busy || loading} onClick={start}>
    <Icon>add</Icon><span>New Chat</span>
  </button>

  const toggleLabel = sidebar ? (collapsed ? 'Expand conversation sidebar' : 'Collapse conversation sidebar') : 'Conversation History'
  return <div className="finn-layout" data-sidebar={sidebar && shown ? 'open' : undefined} ref={rootRef}
    onKeyDown={event => {
      if (event.key === 'Escape' && overlay && event.target.closest('dialog') === rootRef.current?.closest('dialog')) {
        event.preventDefault()
        event.stopPropagation()
        closeOverlay(true)
      }
    }}>
    <div className="finn-chat-toolbar" role="group" aria-label="Finn chat controls">
      <button ref={toggleRef} className="finn-button finn-history-toggle" type="button" aria-expanded={shown}
        aria-controls={shown ? id : undefined} aria-label={toggleLabel} title={toggleLabel}
        onClick={() => sidebar ? setCollapsed(!collapsed) : setOpenOverlay(overlay ? '' : overlayMode)}>
        <Icon>{sidebar ? 'side_navigation' : 'history'}</Icon>
        {!sidebar && <span>Conversation History</span>}
      </button>
      {!(sidebar && shown) && newChat}
      <button className="finn-button finn-privacy-button" type="button" aria-label="Profile & privacy" title="Profile & privacy"
        disabled={busy || loading || Boolean(loadError)} onClick={onPrivacy}><Icon>tune</Icon></button>
    </div>
    {shown && <aside ref={historyRef} id={id} tabIndex={-1} aria-labelledby={titleId}
      className={'finn-history-pane finn-history-' + (sidebar ? 'sidebar' : overlayMode)}>
      <header className="finn-history-heading">
        {sidebar && newChat}
        <div><h3 id={titleId}>Conversation History</h3>
          {!sidebar && <button className="finn-button finn-history-more" type="button" aria-label="Close conversation history"
            title="Close conversation history" onClick={() => closeOverlay(true)}><Icon>close</Icon></button>}
        </div>
      </header>
      <ChatList items={items} currentId={currentId} loading={loading} loadError={loadError} busy={busy}
        replying={replying} onSelect={itemId => {
          if (overlay) closeOverlay(true)
          onSelect(itemId)
        }} onAction={onAction} />
    </aside>}
    {children}
  </div>
}
