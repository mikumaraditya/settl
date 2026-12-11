import { useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import axios from '../api/axios'
import { useAuth } from '../context/AuthContext'
import AuthEntryLayout from '../components/AuthEntryLayout'
import LoadingSkeleton from '../components/LoadingSkeleton'
import { newPasswordError, passwordHint } from '../utils/password'
import { profileLink, safeReturnTo } from '../utils/profileFlow'

export default function VerifyEmail() {
  const { hash, search } = useLocation()
  const token = new URLSearchParams(hash.slice(1)).get('token') || new URLSearchParams(search).get('token') || ''
  const { isAuthLoading } = useAuth()
  if (isAuthLoading) return <LoadingSkeleton />
  return <AccountSetup key={token} token={token} />
}

function AccountSetup({ token }) {
  const navigate = useNavigate()
  const { login, user } = useAuth()
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [requirePassword, setRequirePassword] = useState(!user || user.isEmailVerified)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [invalidLink, setInvalidLink] = useState(!/^[a-f0-9]{64}$/.test(token))

  async function submit(event) {
    event.preventDefault()
    if (saving) return
    if (requirePassword) {
      if (password !== confirmation) return setError('The passwords don’t match.')
      const validationError = newPasswordError(password)
      if (validationError) return setError(validationError)
    }
    setSaving(true)
    setError('')
    try {
      const { data } = await axios.post('/auth/verify-email', { token, ...(requirePassword && { password }) })
      let returnTo = ''
      try {
        const key = 'settl:verify-return:' + data._id
        returnTo = safeReturnTo(localStorage.getItem(key))
        localStorage.removeItem(key)
        localStorage.removeItem('settl:verify-later:' + data._id)
        localStorage.setItem('settl:email-verified:' + data._id, String(Date.now()))
      } catch { /* Storage is optional. */ }
      login(data)
      navigate(returnTo || '/dashboard', { replace: true })
    } catch (err) {
      const code = err.response?.data?.code
      if (code === 'VERIFICATION_LINK_INVALID') setInvalidLink(true)
      else if (code === 'VERIFICATION_SETUP_REQUIRED') setRequirePassword(true)
      else setError(err.response?.data?.message || 'Could not verify your email. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <AuthEntryLayout title={invalidLink ? 'Request a verification link' : 'Verify your email'}
      description={invalidLink ? 'Open Profile to request a new link, or sign in to continue.' : requirePassword
        ? 'Choose a password to confirm this email when opening the link outside your Settl session.'
        : 'Confirm that this email belongs to you to enable shared groups and account recovery.'}
      footer={<Link to={user ? '/dashboard' : '/login'}>{user ? 'Back to dashboard' : 'Back to sign in'}</Link>}>
      {invalidLink ? (
        <div className="auth-state-panel"><Link to={user ? profileLink('verification') : '/register'} className="login-submit">
          {user ? 'Open Profile' : 'Open account setup'}
        </Link></div>
      ) : (
        <form className="login-form" onSubmit={submit} aria-busy={saving}>
          {requirePassword && (
            <>
              <div className="login-field">
                <label htmlFor="setup-password">New password</label>
                <input id="setup-password" type="password" autoComplete="new-password" minLength={8}
                  aria-describedby="setup-password-hint" required value={password} onChange={event => setPassword(event.target.value)} />
                <small id="setup-password-hint">{passwordHint}</small>
              </div>
              <div className="login-field">
                <label htmlFor="setup-confirmation">Confirm new password</label>
                <input id="setup-confirmation" type="password" autoComplete="new-password" required
                  value={confirmation} onChange={event => setConfirmation(event.target.value)} />
              </div>
            </>
          )}
          {error && <p className="login-error" role="alert">{error}</p>}
          <button type="submit" className="login-submit" disabled={saving}>{saving ? 'Verifying…' : 'Verify email'}</button>
        </form>
      )}
    </AuthEntryLayout>
  )
}
