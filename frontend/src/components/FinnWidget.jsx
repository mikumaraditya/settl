import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Outlet, useMatch, useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import './FinnWidget.css'

const Finn = lazy(() => import('../pages/Finn'))
const label = 'Finn — Your AI Financial Mentor'
const compactOnMobile = '(max-width: 767px), (max-height: 450px)'

function FinnIcon() {
  return <svg viewBox="0 0 28 28" width="27" height="27" fill="none" aria-hidden="true">
    <path d="M16.5 5.5H9.8A5.3 5.3 0 0 0 4.5 10.8v5.4a5.3 5.3 0 0 0 5.3 5.3h1l3.2 3v-3h4.2a5.3 5.3 0 0 0 5.3-5.3v-3.7"
      stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M20.5 2.5c0 3.3-1.2 4.5-4.5 4.5 3.3 0 4.5 1.2 4.5 4.5 0-3.3 1.2-4.5 4.5-4.5-3.3 0-4.5-1.2-4.5-4.5Z" fill="currentColor" />
    <circle cx="10.5" cy="13.2" r="1.2" fill="currentColor" />
    <circle cx="16.5" cy="13.2" r="1.2" fill="currentColor" />
    <path d="M12 16.7c.8.8 2.2.8 3 0" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
  </svg>
}

function PanelControl({ label: title, icon, onClick }) {
  return <button className="finn-panel-control" type="button" aria-label={title} title={title} onClick={onClick}>
    <span className="material-symbols-outlined" aria-hidden="true">{icon}</span>
  </button>
}

function FinnWorkspace() {
  const openFullPage = Boolean(useMatch('/finn'))
  const navigate = useNavigate()
  const [view, setView] = useState('closed')
  const [started, setStarted] = useState(openFullPage)
  const presentation = openFullPage ? 'expanded' : view
  const visible = presentation === 'compact' || presentation === 'expanded'
  const dialogRef = useRef(null)
  const headingRef = useRef(null)
  const launcherRef = useRef(null)
  const returnFocus = useRef(false)
  const panelId = useId()
  const titleId = useId()

  function changeView(next) {
    setStarted(true)
    setView(next)
    if (openFullPage && next !== 'expanded') navigate('/dashboard', { replace: true })
    if (next === 'closed' || next === 'minimized') returnFocus.current = true
  }

  useLayoutEffect(() => {
    const panel = dialogRef.current
    if (!visible) {
      if (panel.open) panel.close()
      if (returnFocus.current) {
        returnFocus.current = false
        launcherRef.current?.focus()
      }
      return
    }

    const media = window.matchMedia(compactOnMobile)
    const show = () => {
      const modal = presentation === 'expanded' || media.matches
      if (panel.open && panel.matches(':modal') === modal) return
      const focused = document.activeElement
      const wasInside = panel.contains(focused)
      if (panel.open) panel.close()
      if (modal) panel.showModal()
      else panel.show()
      if (wasInside && panel.contains(focused)) focused.focus({ preventScroll: true })
      else headingRef.current?.focus({ preventScroll: true })
    }
    show()
    media.addEventListener('change', show)
    return () => media.removeEventListener('change', show)
  }, [presentation, visible])

  useEffect(() => {
    const viewport = window.visualViewport
    if (!visible || !viewport) return
    const panel = dialogRef.current
    function sync() {
      panel.style.setProperty('--finn-viewport-height', viewport.height + 'px')
      panel.style.setProperty('--finn-viewport-top', viewport.offsetTop + 'px')
    }
    sync()
    viewport.addEventListener('resize', sync)
    viewport.addEventListener('scroll', sync)
    return () => {
      viewport.removeEventListener('resize', sync)
      viewport.removeEventListener('scroll', sync)
    }
  }, [visible])

  return <>
    <div className="finn-workspace" data-finn-view={presentation}><Outlet /></div>
    <div className="finn-widget">
      <button ref={launcherRef} className="finn-launcher" type="button" aria-label={label} title={label}
        aria-controls={panelId} aria-haspopup="dialog" aria-expanded={visible}
        onClick={() => changeView(visible ? 'minimized' : 'compact')}>
        <FinnIcon />
      </button>
      <dialog ref={dialogRef} id={panelId} className="finn-panel" data-view={presentation} aria-labelledby={titleId}
        onCancel={event => { if (event.target === dialogRef.current) { event.preventDefault(); changeView('closed') } }}
        onKeyDown={event => {
          if (event.key === 'Escape' && !dialogRef.current.matches(':modal') && event.target.closest('dialog') === dialogRef.current) {
            event.preventDefault()
            changeView('closed')
          }
        }}>
        <header className="finn-panel-header">
          <div className="finn-panel-identity">
            <span className="finn-panel-icon"><FinnIcon /></span>
            <div>
              <h2 id={titleId} ref={headingRef} tabIndex={-1}>Finn</h2>
              <p>Your Personal Financial Mentor</p>
            </div>
          </div>
          <div className="finn-panel-controls">
            {presentation !== 'expanded' && <PanelControl label="Minimize Finn" icon="remove" onClick={() => changeView('minimized')} />}
            {presentation === 'expanded'
              ? <PanelControl label="Restore floating view" icon="close_fullscreen" onClick={() => changeView('compact')} />
              : <PanelControl label="Expand Finn to full screen" icon="open_in_full" onClick={() => changeView('expanded')} />}
            <PanelControl label="Close Finn" icon="close" onClick={() => changeView('closed')} />
          </div>
        </header>
        {(started || visible) && <Suspense fallback={<p className="finn-panel-loading" role="status">Opening Finn…</p>}>
          <Finn visible={visible} expanded={presentation === 'expanded'} />
        </Suspense>}
      </dialog>
    </div>
  </>
}

export default function AuthenticatedWorkspace() {
  const { user, isAuthLoading, authError } = useAuth()
  return user && !isAuthLoading && !authError ? <FinnWorkspace key={user._id} /> : <Outlet />
}
