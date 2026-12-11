import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import axios from '../api/axios'
import AuthEntryLayout from '../components/AuthEntryLayout'
import GoogleLoginButton from '../components/GoogleLoginButton'
import { useAuth } from '../context/AuthContext'
import { newPasswordError, passwordHint } from '../utils/password'

export default function Register() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [requested, setRequested] = useState(false)
  const [existing, setExisting] = useState(false)
  const [error, setError] = useState('')
  const { login } = useAuth()
  const navigate = useNavigate()

  async function submit(event) {
    event.preventDefault()
    if (loading) return
    const invalid = newPasswordError(password)
    if (invalid) return setError(invalid)
    setLoading(true)
    setError('')
    try {
      const { data } = await axios.post('/auth/register', { email, password, mode: 'password' })
      login(data)
      navigate('/dashboard', { replace: true })
    } catch (err) {
      setExisting(err.response?.data?.code === 'ACCOUNT_EXISTS')
      setError(err.response?.data?.message || 'Could not start account setup. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  async function sendSetupLink() {
    setLoading(true)
    setError('')
    try {
      await axios.post('/auth/register', { email })
      setRequested(true)
    } catch (err) {
      setError(err.response?.data?.message || 'Could not send the setup link.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthEntryLayout title={requested ? 'Look for your setup link' : 'Create your account'}
      description={requested ? 'If setup is incomplete, look for a link from Settl to verify your email and finish setting up the account.' : 'Create a password and start exploring Settl.'}
      footer={<>Already have an account? <Link to="/login">Sign in</Link></>}>
      {requested ? (
        <div className="auth-state-panel" role="status">
          <p>If you don’t see the email, check Spam or request another link after a minute.</p>
          <button type="button" className="auth-secondary-action" onClick={() => setRequested(false)}>Request another link</button>
        </div>
      ) : (
        <>
          <GoogleLoginButton onLoginSuccess={data => {
            if (data.linkRequired) {
              setError('Sign in to your existing Settl account first, then link Google in Profile.')
              return
            }
            login(data)
            navigate('/dashboard', { replace: true })
          }} />
          <div className="login-divider">or create an account with email</div>
          <form onSubmit={submit} className="login-form" aria-busy={loading}>
            <div className="login-field">
              <label htmlFor="signup-email">Email address</label>
              <input id="signup-email" type="email" autoComplete="username" required maxLength={254}
                value={email} onChange={event => { setEmail(event.target.value); setExisting(false); setError('') }} />
            </div>
            <div className="login-field">
              <label htmlFor="signup-password">Password</label>
              <input id="signup-password" type="password" autoComplete="new-password" minLength={8} required
                aria-describedby="signup-password-hint" value={password} onChange={event => setPassword(event.target.value)} />
              <small id="signup-password-hint">{passwordHint}</small>
            </div>
            {error && <p className="login-error" role="alert">{error}</p>}
            <button type="submit" disabled={loading} className="login-submit">{loading ? 'Working…' : 'Create account'}</button>
            {existing && <button type="button" className="auth-secondary-action" disabled={loading} onClick={sendSetupLink}>Send account setup link</button>}
          </form>
        </>
      )}
    </AuthEntryLayout>
  )
}
