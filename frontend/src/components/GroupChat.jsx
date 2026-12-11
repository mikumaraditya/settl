import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import axios from '../api/axios'
import './GroupChat.css'

function mergeMessages(previous, incoming) {
  const byId = new Map(previous.map(message => [message._id, message]))
  for (const message of incoming) byId.set(message._id, message)
  return Array.from(byId.values()).sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt) || a._id.localeCompare(b._id))
}

export default function GroupChat({ groupId, groupSocket, userId }) {
  const [messages, setMessages] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [olderCursor, setOlderCursor] = useState()
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [olderError, setOlderError] = useState('')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const pending = useRef(false)
  const sendAttempt = useRef(null)
  const list = useRef(null)
  const followLatest = useRef(true)
  const olderRequest = useRef(null)
  const scrollAnchor = useRef(null)
  // Advance only from ordered HTTP pages. A live message can arrive before
  // catch-up finishes and must not skip over an earlier missed message.
  const syncedThrough = useRef(null)

  useEffect(() => () => olderRequest.current?.abort(), [groupId])

  useEffect(() => {
    const controller = new AbortController()
    const socket = groupSocket.current
    let syncing = false
    let syncAgain = false
    async function sync() {
      if (controller.signal.aborted) return
      if (syncing) {
        syncAgain = true
        return
      }
      syncing = true
      try {
        do {
          syncAgain = false
          let more
          do {
            const after = syncedThrough.current
            const { data } = await axios.get('/messages/group/' + groupId, {
              signal: controller.signal, params: after ? { after } : { paginated: 1 },
            })
            if (controller.signal.aborted) return
            const page = data.messages
            if (page.length) setMessages(current => mergeMessages(current, page))
            if (!after) setOlderCursor(data.nextCursor)
            syncedThrough.current = page.at(-1)?._id || after || 'start'
            more = Boolean(after && data.nextCursor)
          } while (more)
        } while (syncAgain)
        setLoadError(false)
      } catch {
        if (!controller.signal.aborted) setLoadError(true)
      } finally {
        syncing = false
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    function receive(message) {
      if (message.group === groupId) setMessages(current => mergeMessages(current, [message]))
    }
    function onGroupJoined(joinedGroupId) {
      if (joinedGroupId === groupId) void sync()
    }
    socket?.on('message_created', receive)
    socket?.on('group_joined', onGroupJoined)
    void sync()
    // Recover messages missed while the tab slept or the room was rejoining.
    const timer = window.setInterval(() => { if (!document.hidden) void sync() }, 30000)
    window.addEventListener('focus', sync)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', sync)
      socket?.off('message_created', receive)
      socket?.off('group_joined', onGroupJoined)
    }
  }, [groupId, groupSocket, retry])

  useLayoutEffect(() => {
    const log = list.current
    const anchor = scrollAnchor.current
    scrollAnchor.current = null
    if (!log) return
    if (anchor && log.contains(anchor.element)) {
      log.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top
    } else if (followLatest.current) {
      log.scrollTop = log.scrollHeight
    }
  }, [messages])

  async function loadOlder() {
    if (!olderCursor || olderRequest.current) return
    const controller = new AbortController()
    olderRequest.current = controller
    setLoadingOlder(true)
    setOlderError('')
    try {
      const { data } = await axios.get('/messages/group/' + groupId, {
        signal: controller.signal, params: { before: olderCursor },
      })
      if (controller.signal.aborted) return
      const first = list.current?.firstElementChild
      if (first) scrollAnchor.current = { element: first, top: first.getBoundingClientRect().top }
      followLatest.current = false
      setMessages(current => mergeMessages(current, data.messages))
      setOlderCursor(data.nextCursor)
    } catch (error) {
      if (!controller.signal.aborted) {
        setOlderError(error.response?.data?.message || 'Could not load older messages. Please try again.')
      }
    } finally {
      if (olderRequest.current === controller) olderRequest.current = null
      if (!controller.signal.aborted) setLoadingOlder(false)
    }
  }

  async function send(event) {
    event.preventDefault()
    const content = draft.trim()
    if (!content || pending.current) return
    if (sendAttempt.current?.content !== content) {
      const bytes = crypto.getRandomValues(new Uint8Array(16))
      const clientMessageId = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
      sendAttempt.current = { content, clientMessageId }
    }
    pending.current = true
    setSending(true)
    setSendError('')
    try {
      const { data } = await axios.post('/messages', { groupId, ...sendAttempt.current }, { timeout: 15_000 })
      followLatest.current = true
      setMessages(current => mergeMessages(current, [data]))
      sendAttempt.current = null
      setDraft('')
    } catch (error) {
      setSendError(error.response?.data?.message || 'Could not confirm delivery. You can retry the same message.')
    } finally {
      pending.current = false
      setSending(false)
    }
  }

  return (
    <section className="ledger-panel group-chat" aria-labelledby="group-chat-title">
      <h2 id="group-chat-title">Group chat</h2>
      {loading && <p role="status">Loading messages…</p>}
      {loadError && <p role="alert">Could not load messages. <button type="button" className="ledger-small-button" onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
      {!loading && !loadError && !messages.length && <p>No messages yet.</p>}
      {olderCursor && (
        <button type="button" className="ledger-small-button group-chat-older" onClick={loadOlder} disabled={loadingOlder}>
          {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
        </button>
      )}
      {olderError && <p role="alert">{olderError}</p>}
      <div className="group-chat-log" role="log" aria-label="Chat messages" ref={list} onScroll={event => {
        const el = event.currentTarget
        followLatest.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
      }}>
        {messages.map(message => {
          const own = message.sender?._id === userId
          return <article key={message._id} className={own ? 'group-chat-message own' : 'group-chat-message'}>
            <header><strong>{own ? 'You' : message.sender?.name || 'Former member'}</strong>
              <time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</time>
            </header>
            <p>{message.content}</p>
          </article>
        })}
      </div>
      <form onSubmit={send}>
        <label htmlFor="group-chat-draft">Message</label>
        <textarea id="group-chat-draft" placeholder="Write a message…" rows={2} maxLength={1000}
          value={draft} readOnly={sending} onChange={event => setDraft(event.target.value)} />
        {sendError && <p role="alert">{sendError}</p>}
        <button type="submit" className="ledger-action ledger-action-primary" disabled={sending || !draft.trim()}>
          {sending ? 'Sending…' : 'Send message'}
        </button>
      </form>
    </section>
  )
}
