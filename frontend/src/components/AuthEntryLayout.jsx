import { Link } from 'react-router-dom'
import BrandMark from './BrandMark'
import ThemeToggle from './ThemeToggle'
import './AuthEntryLayout.css'

export default function AuthEntryLayout({ title, description, footer, signup = false, children }) {
  return (
    <div className={`login-page${signup ? ' login-page-signup' : ''}`}>
      <div className="login-layout">
        <div className="login-main">
          <header className="login-topbar">
            <Link to="/" className="login-brand" aria-label="Settl home">
              <span className="login-brand-icon"><BrandMark size={30} /></span>
              <span>settl<span className="login-brand-period">.</span></span>
            </Link>
            <ThemeToggle className="login-theme" />
          </header>

          <main className="login-content" aria-labelledby="auth-entry-heading">
            <div className="login-heading">
              <h1 id="auth-entry-heading">{title}</h1>
              <p>{description}</p>
            </div>
            {children}
            {footer && <p className="login-register">{footer}</p>}
          </main>
        </div>

        <aside className="login-visual" aria-hidden="true">
          <img src="/settl-shared-table.jpg" width="960" height="960" alt="" />
          <div className="login-visual-copy">
            <p>{signup ? 'Get together.' : 'Split now.'}<br /><span>{signup ? 'Split the cost.' : 'Settl later.'}</span></p>
          </div>
        </aside>
      </div>
    </div>
  )
}
