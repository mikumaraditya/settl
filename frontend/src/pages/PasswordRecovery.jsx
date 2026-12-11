import { useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import axios from '../api/axios'
import AuthEntryLayout from '../components/AuthEntryLayout'
import { newPasswordError, passwordHint } from '../utils/password'

export function ForgotPassword() {
  const [email, setEmail] = useState('')
  const [sending, setSending] = useState(false)
  const [requested, setRequested] = useState(false)
  const [error, setError] = useState('')

  async function submit(event) {
    event.preventDefault()
    if (sending) return
    setSending(true)
    setError('')
    try {
      await axios.post('/auth/forgot-password', { email })
      setRequested(true)
    } catch (err) {
      setError(err.response?.data?.message || 'We could not request a reset link. Try again.')
    } finally {
      setSending(false)
    }
  }

  return (
    <AuthEntryLayout title={requested ? 'Reset request received' : 'Forgot your password?'}
      description={requested ? 'If a Settl account matches that email address, look for a password reset link.' : 'Enter your Settl email address to request a password reset link.'}
      footer={<Link to="/login">Back to sign in</Link>}>
      {requested ? (
        <div className="auth-state-panel" role="status">
          <p>The link expires after 30 minutes. If you don’t see it, check Spam, then try again after a minute.</p>
          <button type="button" className="auth-secondary-action" onClick={() => setRequested(false)}>Request another link</button>
        </div>
      ) : (
        <form className="login-form" onSubmit={submit} aria-busy={sending}>
          <div className="login-field">
            <label htmlFor="recovery-email">Email address</label>
            <input id="recovery-email" type="email" autoComplete="email" required value={email}
              onChange={event => setEmail(event.target.value)} />
          </div>
          {error && <p className="login-error" role="alert">{error}</p>}
          <button type="submit" className="login-submit" disabled={sending}>{sending ? 'Requesting…' : 'Send reset link'}</button>
        </form>
      )}
    </AuthEntryLayout>
  )
}

export function ResetPassword() {
  const { hash } = useLocation()
  const token = new URLSearchParams(hash.slice(1)).get('token') || ''
  return <ResetPasswordForm key={token} token={token} />
}

function ResetPasswordForm({ token }) {
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [saving, setSaving] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState('')
  const [invalidLink, setInvalidLink] = useState(!/^[a-f0-9]{64}$/.test(token))

  async function submit(event) {
    event.preventDefault()
    if (saving) return
    if (password !== confirmation) {
      setError('The passwords don’t match.')
      return
    }
    const validationError = newPasswordError(password)
    if (validationError) return setError(validationError)
    setSaving(true)
    setError('')
    try {
      await axios.post('/auth/reset-password', { token, newPassword: password })
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
      setPassword('')
      setConfirmation('')
      setDone(true)
    } catch (err) {
      if (err.response?.data?.code === 'RESET_LINK_INVALID') setInvalidLink(true)
      else setError(err.response?.data?.message || 'We could not update your password. Try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <AuthEntryLayout title={done ? 'Password updated' : 'Reset your password'}
      description={done ? 'Sign in again using your new password.' : 'Choose a new password for your Settl account.'}
      footer={<Link to="/login" reloadDocument>Back to sign in</Link>}>
      {done ? (
        <div className="auth-state-panel" role="status">
          <p>Your other Settl sessions have been signed out.</p>
          <Link to="/login" reloadDocument className="login-submit">Sign in</Link>
        </div>
      ) : invalidLink ? (
        <div className="auth-state-panel">
          <p role="alert">This reset link is invalid, has expired, or was already used.</p>
          <Link to="/forgot-password" className="login-submit">Request a new link</Link>
        </div>
      ) : (
        <form className="login-form" onSubmit={submit} aria-busy={saving}>
          <div className="login-field">
            <label htmlFor="reset-password">New password</label>
            <input id="reset-password" type="password" autoComplete="new-password"
              aria-describedby="reset-password-help" minLength={8} required value={password}
              onChange={event => setPassword(event.target.value)} />
            <small id="reset-password-help">{passwordHint}</small>
          </div>
          <div className="login-field">
            <label htmlFor="reset-confirmation">Confirm new password</label>
            <input id="reset-confirmation" type="password" autoComplete="new-password" required
              value={confirmation} onChange={event => setConfirmation(event.target.value)} />
          </div>
          {error && <p className="login-error" role="alert">{error}</p>}
          <button type="submit" className="login-submit" disabled={saving}>{saving ? 'Updating…' : 'Update password'}</button>
        </form>
      )}
    </AuthEntryLayout>
  )
}
