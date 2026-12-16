import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import axios from '../api/axios'
import GoogleLoginButton from '../components/GoogleLoginButton'
import AuthEntryLayout from '../components/AuthEntryLayout'

export default function Login() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const statementId = params.get('statement') || ''
  const afterLogin = /^[a-f0-9]{24}$/i.test(statementId) ? '/group/' + statementId + '/statement' : '/dashboard'
  const { login } = useAuth()
  const [form, setForm] = useState({ email: '', password: '' })
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [googleLink, setGoogleLink] = useState(null)

  const handleSubmit = async (event) => {
    event.preventDefault()
    if (loading) return
    setLoading(true)
    setError('')
    try {
      const { data } = googleLink
        ? await axios.post('/auth/google', { token: googleLink, password: form.password })
        : await axios.post('/auth/login', form)
      login(data)
      navigate(afterLogin)
    } catch (err) {
      setError(err.response?.data?.message || 'We could not sign you in. Check your details and try again.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthEntryLayout
      title={googleLink ? 'Link your Google account' : 'Sign in to Settl'}
      description={googleLink ? 'Link Google for faster sign-in. Enter your Settl password once to confirm it’s your account.' : 'Pick up where you left off with your groups.'}
      footer={<>New to Settl? <Link to="/register">Create an account</Link></>}
    >
      {!googleLink && (
        <>
          <GoogleLoginButton onLoginSuccess={(data, credential) => {
            if (data.linkRequired) {
              setForm({ email: data.email, password: '' })
              setError('')
              setGoogleLink(credential)
            } else {
              login(data)
              navigate(afterLogin, { replace: true })
            }
          }} />
          <div className="login-divider">or sign in with email</div>
        </>
      )}

      <form className="login-form" onSubmit={handleSubmit} aria-busy={loading}>
        <div className="login-field">
          <label htmlFor="email">Email address</label>
          <input id="email" name="email" type="email" autoComplete="username" placeholder="you@example.com"
            value={form.email} readOnly={Boolean(googleLink)} onChange={event => setForm(previous => ({ ...previous, email: event.target.value }))} required />
        </div>

        <div className="login-field">
          <label htmlFor="password">Password</label>
          <div className="login-password">
            <input id="password" name="password" type={showPassword ? 'text' : 'password'}
              autoComplete="current-password" placeholder="Enter your password" value={form.password}
              onChange={event => setForm(previous => ({ ...previous, password: event.target.value }))} required />
            <button type="button" onClick={() => setShowPassword(value => !value)}
              aria-label={showPassword ? 'Hide password' : 'Show password'} aria-controls="password">
              <span className="material-symbols-outlined" aria-hidden="true">{showPassword ? 'visibility_off' : 'visibility'}</span>
            </button>
          </div>
        </div>

        <Link className="login-forgot" to="/forgot-password">Forgot password?</Link>
        {error && <p className="login-error" role="alert">{error}</p>}
        <button className="login-submit" type="submit" disabled={loading}>
          {loading ? (googleLink ? 'Linking…' : 'Signing in…') : googleLink ? 'Link Google account' : 'Sign in'}
          <span className={`material-symbols-outlined${loading ? ' login-spinner' : ''}`} aria-hidden="true">
            {loading ? 'progress_activity' : 'arrow_forward'}
          </span>
        </button>
        {googleLink && (
          <button type="button" className="auth-secondary-action" disabled={loading} onClick={() => {
            setGoogleLink(null)
            setForm(previous => ({ ...previous, password: '' }))
            setError('')
          }}>Back to sign in</button>
        )}
      </form>
    </AuthEntryLayout>
  )
}
