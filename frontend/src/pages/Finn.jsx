import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import axios from '../api/axios'
import { streamFinn } from '../api/finn'
import FinnSettings from '../components/FinnSettings'
import FinnHistory from '../components/FinnHistory'
import FinnConversationDialog from '../components/FinnConversationDialog'
import { detailFields, goalProgressFields, planningFields } from '../utils/finnProfile'
import { getInitialFinnConversationId } from '../utils/finnActiveChat'
import { useAuth } from '../context/AuthContext'
import './Finn.css'

const starters = [
  ['Build a realistic budget', 'Help me make a realistic monthly budget with room for essentials and irregular bills.'],
  ['Manage my first salary', 'Help me decide what to do with my first salary using take-home pay.'],
  ['Save more each month', 'Help me find realistic ways to save money without sacrificing essentials.'],
  ['Build an emergency fund', 'Help me choose a realistic emergency fund target for my income and obligations.'],
  ['Reduce my debt', 'Help me compare debt repayment strategies using my balances, rates and affordable payments.'],
  ['Can I afford this?', 'Help me decide whether I can afford a purchase now, should save for it, or could manage the EMI.'],
  ['Grow my wealth', 'Help me understand how to build wealth over time, including fees, inflation and risk.'],
]
const officialLinks = new Set([
  'https://rbi.org.in/financialeducation/Home.aspx',
  'https://investor.sebi.gov.in/moneymatters.html',
])
const blank = () => ({ id: '', title: '', turns: [] })

function readActiveChat(key) {
  try { return window.sessionStorage.getItem(key) } catch { return null }
}

function rememberActiveChat(key, id) {
  try { window.sessionStorage.setItem(key, id) } catch { /* Storage can be disabled. */ }
}

const markdown = { img: () => null, a: ({ href, children }) => officialLinks.has(href)
  ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span> }
const format = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })

function Message({ question, answer, pending, references }) {
  return <>
    <article className="finn-message finn-user"><h3>You</h3><p>{question}</p></article>
    {(answer || pending) && <article className="finn-message finn-assistant"><h3>Finn</h3>
      {pending && !answer ? <p role="status">Thinking…</p>
        : <ReactMarkdown skipHtml components={markdown} remarkPlugins={[remarkGfm]}>{answer}</ReactMarkdown>}
      {references?.length > 0 && <details className="finn-references">
        <summary>Official reference sources</summary>
        <ul>{references.map(source => <li key={source.url}><a href={source.url} target="_blank" rel="noopener noreferrer">{source.title}</a></li>)}</ul>
      </details>}
    </article>}
  </>
}

function Proposal({ suggestion, profile, onDismiss, onSave }) {
  const { details, goal } = suggestion
  const currentGoal = goal && profile.goals.find(item => item.title.toLowerCase() === goal.title.toLowerCase())
  const currency = number => '₹' + format.format(number)
  return <section className="finn-proposal" aria-label="Confirm financial memory">
    <h3>Review before saving</h3>
    <dl>
      {[...detailFields, ...planningFields].filter(([key]) => Object.hasOwn(details, key)).map(([key, name, type]) => {
        const show = value => key === 'debtAnnualRate' ? format.format(value) + '%'
          : type === 'number' && key !== 'dependents' ? currency(value) : value
        return <div key={key}><dt>{name}</dt><dd>{Object.hasOwn(profile.details, key) && <del>{show(profile.details[key])}</del>} {show(details[key])}</dd></div>
      })}
      {goal && <div><dt>{currentGoal ? 'Update goal' : 'New goal'} <strong>{goal.title}</strong></dt>
        <dd>{currentGoal && <del>{currency(currentGoal.target)} target, {currency(currentGoal.saved)} saved, {currentGoal.months} months</del>}
          <span>{currency(goal.target)} target, {currency(goal.saved)} saved, {goal.months} months</span></dd></div>}
      {goal && goalProgressFields.filter(([key]) => Object.hasOwn(goal, key) && currentGoal?.[key] !== goal[key]).map(([key, label, type]) => {
        const show = value => type === 'number' ? currency(value) : value
        return <div key={key}><dt>{label}</dt><dd>{currentGoal?.[key] !== undefined && <del>{show(currentGoal[key])}</del>} {show(goal[key])}</dd></div>
      })}
    </dl>
    <div className="finn-inline">
      <button className="finn-button finn-primary" type="button" onClick={onSave}>Save to financial profile</button>
      <button className="finn-button" type="button" onClick={onDismiss}>Dismiss</button>
    </div>
  </section>
}

export default function Finn({ visible, expanded }) {
  const { user } = useAuth()
  const activeChatKey = 'settl_finn_active_chat:' + user._id
  const [state, setState] = useState(null)
  const [current, setCurrent] = useState(blank)
  const [draft, setDraft] = useState('')
  const [useSettl, setUseSettl] = useState(false)
  const [progress, setProgress] = useState(null)
  const [attempt, setAttempt] = useState(null)
  const [replyError, setReplyError] = useState('')
  const [settings, setSettings] = useState(false)
  const [proposal, setProposal] = useState(null)
  const [conversationAction, setConversationAction] = useState(null)
  const [checking, setChecking] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(false)
  const controller = useRef(null)
  const composer = useRef(null)
  const chat = useRef(null)
  const follow = useRef(true)

  useEffect(() => {
    const load = new AbortController()
    const options = { signal: load.signal }
    async function openFinn() {
      if (load.signal.aborted) return
      try {
        const { data } = await axios.get('/finn', options)
        // An empty selection means the user explicitly started a new chat.
        let id = getInitialFinnConversationId(data.conversations, readActiveChat(activeChatKey))
        if (data.conversations.some(item => item.id === id)) {
          try {
            const { data: conversation } = await axios.get('/finn/conversations/' + id, options)
            if (!load.signal.aborted) {
              setCurrent(conversation)
              rememberActiveChat(activeChatKey, id)
            }
          } catch (error) {
            if (load.signal.aborted) return
            if (error.response?.status === 404) {
              data.conversations = data.conversations.filter(item => item.id !== id)
              id = getInitialFinnConversationId(data.conversations, readActiveChat(activeChatKey))
              if (id) {
                try {
                  const { data: conversation } = await axios.get('/finn/conversations/' + id, options)
                  if (!load.signal.aborted) {
                    setCurrent(conversation)
                    rememberActiveChat(activeChatKey, id)
                  }
                } catch (fallbackError) {
                  if (load.signal.aborted) return
                  if (fallbackError.response?.status === 404) {
                    data.conversations = data.conversations.filter(item => item.id !== id)
                    rememberActiveChat(activeChatKey, '')
                  } else {
                    setReplyError('Could not reopen the last conversation. Select it in Conversation History to try again.')
                  }
                }
              } else {
                rememberActiveChat(activeChatKey, '')
              }
            } else {
              setReplyError('Could not reopen the last conversation. Select it in Conversation History to try again.')
            }
          }
        }
        if (!load.signal.aborted) setState(data)
      } catch {
        if (!load.signal.aborted) setLoadError('Could not open Finn. Refresh the page to try again.')
      }
    }
    queueMicrotask(openFinn)
    return () => { load.abort(); controller.current?.abort(); controller.current = null }
  }, [activeChatKey])

  const count = current.turns.length
  useEffect(() => {
    if (visible && follow.current && chat.current) chat.current.scrollTop = chat.current.scrollHeight
  }, [visible, progress, count])

  function resetChat(conversation = blank()) {
    setDraft('')
    setAttempt(null)
    setReplyError('')
    setProposal(null)
    setUseSettl(false)
    setCurrent(conversation)
    rememberActiveChat(activeChatKey, conversation.id)
  }

  async function openChat(id) {
    if (id === current.id) return
    setChecking(true)
    setReplyError('')
    try {
      const { data } = await axios.get('/finn/conversations/' + id)
      resetChat(data)
      rememberActiveChat(activeChatKey, data.id)
      follow.current = true
    } catch (error) {
      setReplyError(error.response?.data?.message || 'Could not open this conversation.')
    } finally { setChecking(false) }
  }

  async function send(retry = null) {
    if (controller.current || checking || !state?.configured) return
    const question = retry?.message || draft.trim()
    if (!question || question.length > 1500) return
    const request = retry ?? { requestId: crypto.randomUUID(), message: question, useSettl }
    const active = new AbortController()
    controller.current = active
    let id = current.id
    follow.current = true
    setDraft('')
    setAttempt(null)
    setProposal(null)
    setUseSettl(false)
    setReplyError('')
    setProgress({ question, answer: '' })
    try {
      if (!id) {
        const { data } = await axios.post('/finn/conversations', {}, { signal: active.signal })
        id = data.id
        setCurrent({ ...data, turns: [] })
        rememberActiveChat(activeChatKey, id)
        setState(previous => ({ ...previous, conversations: [data, ...previous.conversations] }))
      }
      await streamFinn(id, request, active.signal, (type, data) => {
        if (type === 'delta') setProgress(previous => previous && { ...previous, answer: previous.answer + data.text })
        if (type === 'done') {
          setCurrent(previous => ({ ...data.conversation, turns: [
            ...previous.turns.filter(turn => turn.requestId !== data.turn.requestId), data.turn,
          ] }))
          setState(previous => ({ ...previous, conversations: [
            data.conversation, ...previous.conversations.filter(item => item.id !== id),
          ] }))
          setProposal(data.proposal ?? null)
        }
      })
    } catch (error) {
      if (controller.current !== active) return
      setReplyError(active.signal.aborted ? 'Reply stopped.' : error.response?.data?.message || error.message || 'Finn could not reply.')
      setAttempt(request)
    } finally {
      if (controller.current === active) {
        controller.current = null
        setProgress(null)
        if (composer.current?.closest('.finn-chat')?.contains(document.activeElement)) composer.current.focus()
      }
    }
  }

  async function saveProfile(profile) {
    const { data } = await axios.put('/finn/profile', profile)
    setState(previous => ({ ...previous, profile: data }))
    if (!data.ledger) setUseSettl(false)
  }

  async function saveProposal() {
    if (busy || !proposal) return
    const profile = state.profile
    let goals = profile.goals
    if (proposal.goal) {
      const index = goals.findIndex(item => item.title.toLowerCase() === proposal.goal.title.toLowerCase())
      goals = index < 0 ? [...goals, proposal.goal] : goals.map((item, i) => i === index ? proposal.goal : item)
    }
    setBusy(true)
    setReplyError('')
    try {
      await saveProfile({ ...profile, revision: proposal.revision, details: { ...profile.details, ...proposal.details }, goals })
      setProposal(null)
    } catch (error) {
      setReplyError(error.response?.data?.message || 'Could not save this suggestion.')
    } finally { setBusy(false) }
  }

  async function openPrivacy() {
    setBusy(true)
    try {
      const { data } = await axios.get('/finn')
      setState(data)
      setSettings(true)
    } catch { setReplyError('Could not open Finn settings.') } finally { setBusy(false) }
  }

  async function updateConversation(title) {
    const { item: { id }, type } = conversationAction
    const path = '/finn/conversations/' + id
    if (type === 'delete') {
      await axios.delete(path)
      setState(previous => ({ ...previous, conversations: previous.conversations.filter(item => item.id !== id) }))
      if (current.id === id) resetChat()
      return
    }
    const { data } = await axios.patch(path, { title })
    setState(previous => ({ ...previous, conversations: previous.conversations.map(item => item.id === id ? data : item) }))
    setCurrent(previous => previous.id === id ? { ...previous, ...data } : previous)
  }

  async function clearChats() {
    await axios.delete('/finn/conversations')
    setState(previous => ({ ...previous, conversations: [] }))
    resetChat()
  }

  const working = Boolean(progress) || checking || busy
  const canUseSettl = user.isEmailVerified && state?.profile.ledger
  const ready = state?.configured && count < 30
  return (
    <div className="finn-content">
      <FinnHistory expanded={expanded} visible={visible} items={state?.conversations ?? []} currentId={current.id}
        loading={!state && !loadError} loadError={loadError} busy={working} replying={Boolean(progress)}
        onNew={() => { resetChat(); composer.current?.focus() }} onSelect={openChat} onPrivacy={openPrivacy}
        onAction={(type, item, opener) => setConversationAction({ type, item, opener })}>
        {loadError && <p className="finn-error finn-panel-loading" role="alert">{loadError}</p>}
        {!state && !loadError && <p className="finn-panel-loading" role="status">Opening Finn…</p>}
        {state && <section className="finn-chat" aria-label="Chat with Finn">
          <div className="finn-messages" ref={chat} tabIndex={0} aria-label="Conversation messages" onScroll={() => {
            const element = chat.current
            follow.current = element.scrollHeight - element.clientHeight - element.scrollTop < 100
          }}>
            {!count && !progress && !checking && <div className="finn-welcome">
              <h2>What would you like to learn about money?</h2>
              <p>Start with a decision or a goal. Finn can help you compare options and find a next step that fits your budget.</p>
              <div>{starters.map(([label, question]) => <button className="finn-button" key={label} disabled={!ready}
                type="button" onClick={() => { setDraft(question); composer.current?.focus() }}>{label}</button>)}</div>
            </div>}
            {checking && <p role="status">Opening conversation…</p>}
            {!checking && current.turns.map(turn => <Message key={turn.requestId} question={turn.question} answer={turn.answer}
              references={turn.references} />)}
            {progress && <Message {...progress} pending />}
            {proposal && state.profile.memory && <Proposal suggestion={proposal} profile={state.profile}
              onSave={saveProposal} onDismiss={() => setProposal(null)} />}
          </div>
          <form className="finn-compose" onSubmit={event => { event.preventDefault(); send() }}>
            {!state.configured && <p className="finn-note" role="status">Finn chat needs Gemini configuration on this server. Your Settl workspace and Finn settings are still available.</p>}
            {count >= 30 && <p className="finn-note">This conversation is full. Start a new one to continue.</p>}
            {replyError && <div className="finn-error" role="alert">{replyError}
              {attempt && !working && <div className="finn-inline">
                <button className="finn-button" type="button" onClick={() => send(attempt)}>Retry reply</button>
                <button className="finn-button" type="button" onClick={() => { setDraft(attempt.message); setAttempt(null); setReplyError(''); composer.current?.focus() }}>Edit message</button>
              </div>}
            </div>}
            {canUseSettl && <label className="finn-inline"><input type="checkbox" checked={useSettl} disabled={working}
              onChange={event => setUseSettl(event.target.checked)} /> Use my Settl records for this reply</label>}
            <label className="sr-only" htmlFor="finn-message">Ask Finn</label>
            <div className="finn-compose-row">
              <textarea id="finn-message" maxLength={1500} rows={2} value={draft} ref={composer}
                disabled={!ready || working} onChange={event => setDraft(event.target.value)} placeholder="Ask a question about money…" />
              {progress ? <button className="finn-button" type="button" onClick={() => controller.current?.abort()}>Stop</button>
                : <button className="finn-button finn-primary" type="submit" disabled={!ready || !draft.trim() || working}>Send</button>}
            </div>
            <p className="finn-disclosure">Finn provides financial education and general guidance. Consult a qualified professional for advice. Chats are saved in Settl and sent to Google Gemini. Keep passwords, OTPs, PINs and card numbers out of chat.</p>
          </form>
        </section>}
      </FinnHistory>
      {conversationAction && <FinnConversationDialog action={conversationAction} onConfirm={updateConversation}
        onClose={() => setConversationAction(null)} />}
      {settings && <FinnSettings profile={state.profile} verified={user.isEmailVerified} onSave={saveProfile}
        onClearChats={clearChats} onClose={() => setSettings(false)} />}
    </div>
  )
}
