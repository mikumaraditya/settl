import { useEffect, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import Navbar from '../components/Navbar'
import { useAuth } from '../context/AuthContext'
import axios from '../api/axios'
import UpiConfirmModal from '../components/UpiConfirmModal'
import GoogleLoginButton from '../components/GoogleLoginButton'
import { safeReturnTo } from '../utils/profileFlow'
import { newPasswordError, passwordHint } from '../utils/password'
import './Profile.css'

function ProfileIcon({ children }) {
  return <span className="material-symbols-outlined" aria-hidden="true">{children}</span>
}

function ProfileMessage({ message, error }) {
  if (!message) return null
  return (
    <p className={`profile-message${error ? ' profile-message-error' : ''}`} role={error ? 'alert' : 'status'}>
      <ProfileIcon>{error ? 'error' : 'check_circle'}</ProfileIcon>
      {message}
    </p>
  )
}

function PasswordField({ id, label, value, onChange, autoComplete, hint }) {
  const [visible, setVisible] = useState(false)
  return (
    <div className="profile-field">
      <label htmlFor={id}>{label}</label>
      <div className="profile-password-input">
        <input id={id} name={id} type={visible ? 'text' : 'password'} value={value}
          onChange={onChange} autoComplete={autoComplete} aria-describedby={hint ? `${id}-hint` : undefined} required />
        <button type="button" className="profile-icon-button" aria-label={`${visible ? 'Hide' : 'Show'} ${label.toLowerCase()}`}
          aria-controls={id} onClick={() => setVisible(previous => !previous)}>
          <ProfileIcon>{visible ? 'visibility_off' : 'visibility'}</ProfileIcon>
        </button>
      </div>
      {hint && <p className="profile-hint" id={`${id}-hint`}>{hint}</p>}
    </div>
  )
}

export default function Profile() {
  const { user, login, logout, logoutError, signingOut } = useAuth()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const section = params.get('section')
  const returnTo = safeReturnTo(params.get('returnTo'))
  const [sendingVerification, setSendingVerification] = useState(false)
  const [verificationResult, setVerificationResult] = useState(null)
  const [showGoogleLink, setShowGoogleLink] = useState(false)

  useEffect(() => {
    const target = ['verification', 'upi', 'google'].includes(section) && document.getElementById('profile-' + section)
    if (target) {
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'center' })
    }
  }, [section])

  async function sendVerification() {
    setSendingVerification(true)
    setVerificationResult(null)
    try {
      if (returnTo) {
        try { localStorage.setItem(`settl:verify-return:${user._id}`, returnTo) } catch { /* Storage is optional. */ }
      }
      await axios.post('/auth/resend-verification')
      setVerificationResult({ message: 'Verification email sent. Open the link in your inbox.' })
    } catch (err) {
      setVerificationResult({ error: true, message: err.response?.data?.message || 'Could not send a verification email. Try again.' })
    } finally {
      setSendingVerification(false)
    }
  }

  const [name, setName] = useState(user?.name || '')
  const [upiId, setUpiId] = useState(user?.upiId || '')
  const [savingProfile, setSavingProfile] = useState(false)
  const [profileSuccess, setProfileSuccess] = useState('')
  const [profileError, setProfileError] = useState('')
  const [showConfirmModal, setShowConfirmModal] = useState(false)

  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [savingPwd, setSavingPwd] = useState(false)
  const [pwdSuccess, setPwdSuccess] = useState('')
  const [pwdError, setPwdError] = useState('')

  const initials = (user?.name?.trim() || 'Settl').split(/\s+/).slice(0, 2).map(part => part[0]).join('')
  const profileChanged = name.trim() !== (user?.name || '') || upiId.trim() !== (user?.upiId || '')

  const submitProfile = async () => {
    setSavingProfile(true)
    setProfileSuccess('')
    setProfileError('')
    try {
      const { data } = await axios.put('/auth/profile', { name: name.trim(), upiId: upiId.trim() })
      login(data)
      setProfileSuccess('Profile updated.')
    } catch (err) {
      setProfileError(err.response?.data?.message || 'Failed to update profile')
    } finally {
      setSavingProfile(false)
    }
  }

  const handleProfileSave = (e) => {
    e.preventDefault()
    if (!profileChanged || savingProfile) return
    if (!name.trim()) return setProfileError('Name cannot be empty')
    
    const upiRegex = /^[a-zA-Z0-9.\-_]{3,50}@(oksbi|paytm|ybl|barodampay|okaxis|okhdfcbank|okicici|okbizaxis|ibl|axl|upi|apl|rapl|yapl|sbi|hdfcbank|icici|axisbank|yesbank|pnb|cnrb|indianbank|iob|unionbank|uboi|idfcbank|federal|kotak|kmbl|boi|uco|cbin|centralbank|dbs|hsbc|sc|citi|postbank|ippb|airtel|airtelmail|jio|cred|slice|sliceaxis|fi|jupiter|waaxis|wasbi|waicici|wahdfc|bob)$/i
    if (upiId.trim() && !upiRegex.test(upiId.trim())) {
      return setProfileError('Please enter a valid UPI ID with a valid bank handle (e.g. name@oksbi, name@paytm, name@ybl)')
    }

    if (upiId.trim() && upiId.trim() !== user?.upiId) {
      setShowConfirmModal(true)
    } else {
      submitProfile()
    }
  }

  const handleConfirmProfileSave = () => {
    setShowConfirmModal(false)
    submitProfile()
  }

  const handlePasswordChange = async (e) => {
    e.preventDefault()
    if (savingPwd || pwdSuccess) return
    setPwdSuccess('')
    setPwdError('')
    if (newPassword !== confirmPassword) return setPwdError('New passwords do not match')
    const validationError = newPasswordError(newPassword)
    if (validationError) return setPwdError(validationError)
    setSavingPwd(true)
    try {
      await axios.put('/auth/change-password', { currentPassword, newPassword })
      setPwdSuccess('Password changed! Please log in again.')
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setTimeout(() => {
        login(null)
        navigate('/login', { replace: true })
      }, 2000)
    } catch (err) {
      setPwdError(err.response?.data?.message || 'Failed to change password')
    } finally {
      setSavingPwd(false)
    }
  }

  return (
    <div className="app-page profile-page min-h-screen pt-14 pb-20 md:pt-0 md:pb-0 md:pl-64">
      <Navbar />
      <main className="profile-main">
        <header className="profile-header">
          <Link className="profile-back" to={returnTo || '/dashboard'}><ProfileIcon>arrow_back</ProfileIcon> {returnTo ? 'Back to what you were doing' : 'Home'}</Link>
          <h1>Profile</h1>
        </header>

        <section className="profile-identity" aria-label="Your account">
          <span className="profile-avatar" aria-hidden="true">{initials}</span>
          <div className="profile-identity-copy">
            <h2>{user?.name || 'Your account'}</h2>
            <p>{user?.email}</p>
          </div>
          <span className={user?.isEmailVerified ? 'profile-status' : 'profile-status profile-status-pending'}>
            <ProfileIcon>{user?.isEmailVerified ? 'verified' : 'mail'}</ProfileIcon>
            {user?.isEmailVerified ? 'Email verified' : 'Email verification pending'}
          </span>
        </section>

        <div className={`profile-grid${user.isEmailVerified ? '' : ' profile-grid-unverified'}`}>
          {!user.isEmailVerified && (
            <section id="profile-verification" tabIndex={-1} className="profile-card profile-verification" aria-labelledby="profile-verification-heading">
              <header className="profile-card-header">
                <span className="profile-tile"><ProfileIcon>mark_email_unread</ProfileIcon></span>
                <h2 id="profile-verification-heading">Verify your email</h2>
              </header>
              <p className="profile-hint">This proves the address belongs to you, enables account recovery and lets you share groups and payments.</p>
              <ProfileMessage message={verificationResult?.message} error={verificationResult?.error} />
              <button type="button" className="profile-button" onClick={sendVerification} disabled={sendingVerification}>
                {sendingVerification ? 'Sending…' : 'Send verification email'}
              </button>
            </section>
          )}
          <section className="profile-card profile-details" aria-labelledby="profile-details-heading">
            <header className="profile-card-header">
              <span className="profile-tile"><ProfileIcon>badge</ProfileIcon></span>
              <h2 id="profile-details-heading">Account details</h2>
            </header>
            <form className="profile-form" onSubmit={handleProfileSave} aria-busy={savingProfile}>
              <div className="profile-field">
                <label htmlFor="profile-name">Full name</label>
                <input id="profile-name" name="name" autoComplete="name" value={name} required
                  onChange={event => { setName(event.target.value); setProfileError(''); setProfileSuccess('') }} />
              </div>
              <div className="profile-field">
                <label htmlFor="profile-upi">UPI ID (optional)</label>
                <input id="profile-upi" name="upiId" inputMode="email" autoCapitalize="none" autoComplete="off"
                  spellCheck={false} placeholder="yourname@oksbi" value={upiId} aria-describedby="profile-upi-hint"
                  onChange={event => { setUpiId(event.target.value); setProfileError(''); setProfileSuccess('') }} />
                <p className="profile-hint" id="profile-upi-hint">Group members use this ID to pay you.</p>
              </div>
              <ProfileMessage message={profileError} error />
              <ProfileMessage message={profileSuccess} />
              <button className="profile-button" type="submit" disabled={savingProfile || !profileChanged}>
                {savingProfile ? 'Saving…' : 'Save changes'}
              </button>
            </form>
          </section>

          <section id="profile-google" tabIndex={-1} className="profile-card profile-google" aria-labelledby="profile-google-heading">
            <header className="profile-card-header">
              <span className="profile-tile"><ProfileIcon>link</ProfileIcon></span>
              <h2 id="profile-google-heading">Google sign-in</h2>
            </header>
            <p className="profile-hint">{user.googleLinked
              ? 'Google is linked, so you can sign in faster. Your Settl password still works too.'
              : 'Optional: link Google for faster sign-in. Your Settl password will still work too.'}</p>
            {!user.googleLinked && (user.isEmailVerified
              ? showGoogleLink
                ? <GoogleLoginButton linking onLoginSuccess={data => { login(data); setShowGoogleLink(false) }} />
                : <button type="button" className="profile-button" onClick={() => setShowGoogleLink(true)}>Link Google account</button>
              : <a href="#profile-verification">Verify your email to link Google</a>)}
          </section>

          <section className="profile-card profile-security" aria-labelledby="profile-password-heading">
            <header className="profile-card-header">
              <span className="profile-tile"><ProfileIcon>lock</ProfileIcon></span>
              <h2 id="profile-password-heading">Change password</h2>
            </header>
            <form className="profile-form" onSubmit={handlePasswordChange} aria-busy={savingPwd}>
              <PasswordField id="current-password" label="Current password" autoComplete="current-password"
                value={currentPassword} onChange={event => { setCurrentPassword(event.target.value); setPwdError('') }} />
              <PasswordField id="new-password" label="New password" autoComplete="new-password"
                value={newPassword} onChange={event => { setNewPassword(event.target.value); setPwdError('') }}
                hint={passwordHint} />
              <PasswordField id="confirm-password" label="Confirm new password" autoComplete="new-password"
                value={confirmPassword} onChange={event => { setConfirmPassword(event.target.value); setPwdError('') }} />
              <ProfileMessage message={pwdError} error />
              <ProfileMessage message={pwdSuccess} />
              <div className="profile-form-actions">
                <button className="profile-button profile-button-secondary" type="submit" disabled={savingPwd || Boolean(pwdSuccess)}>
                  {savingPwd ? 'Changing…' : 'Change password'}
                </button>
                {!pwdSuccess && <p className="profile-hint">You’ll sign in again after changing your password.</p>}
              </div>
            </form>
          </section>
          <section className="profile-card profile-session" aria-labelledby="profile-session-heading">
            <div>
              <h2 id="profile-session-heading">Current session</h2>
              <p className="profile-hint">Sign out of Settl on this device.</p>
              {logoutError && <p className="profile-hint text-[var(--error)]" role="alert">{logoutError}</p>}
            </div>
            <button type="button" className="profile-button profile-button-secondary" disabled={signingOut}
              onClick={async () => { if (await logout()) navigate('/login', { replace: true }) }}>
              <ProfileIcon>logout</ProfileIcon> {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
          </section>
        </div>
      </main>
      <UpiConfirmModal
        open={showConfirmModal}
        upiId={upiId.trim()}
        onConfirm={handleConfirmProfileSave}
        onCancel={() => setShowConfirmModal(false)}
      />
    </div>
  )
}
