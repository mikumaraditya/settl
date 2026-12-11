/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import axios from '../api/axios'

const AuthContext = createContext()

const withoutToken = (userData) => {
  if (!userData) return null
  const safeUser = { ...userData }
  delete safeUser.token
  if (Number.isFinite(safeUser.sessionRemainingMs)) {
    safeUser.sessionDeadline = Date.now() + safeUser.sessionRemainingMs
  }
  delete safeUser.sessionRemainingMs
  return safeUser
}

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null)
  const [isAuthLoading, setIsAuthLoading] = useState(true)
  const [authError, setAuthError] = useState('')
  const [logoutError, setLogoutError] = useState('')
  const [signingOut, setSigningOut] = useState(false)
  const logoutPending = useRef(false)

  const deadline = user?.sessionDeadline
  useEffect(() => {
    if (!Number.isFinite(deadline)) return
    const expireIfDue = () => {
      if (Date.now() >= deadline) {
        setUser(current => current?.sessionDeadline === deadline ? null : current)
        setAuthError('')
      }
    }
    const timer = window.setTimeout(expireIfDue, Math.max(0, deadline - Date.now()))
    document.addEventListener('visibilitychange', expireIfDue)
    window.addEventListener('pageshow', expireIfDue)
    window.addEventListener('focus', expireIfDue)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', expireIfDue)
      window.removeEventListener('pageshow', expireIfDue)
      window.removeEventListener('focus', expireIfDue)
    }
  }, [deadline])

  const refreshSession = useCallback(async () => {
    try {
      const { data } = await axios.get('/auth/me')
      const safeUser = withoutToken(data)
      setUser(safeUser)
      setAuthError('')
      return safeUser
    } catch (error) {
      if (error.response?.status === 401) {
        setUser(null)
        setAuthError('')
        return null
      }

      setAuthError('We could not verify your session. Check your connection and try again.')
      return null
    } finally {
      setIsAuthLoading(false)
    }
  }, [])

  const retrySession = useCallback(() => {
    setIsAuthLoading(true)
    return refreshSession()
  }, [refreshSession])

  useEffect(() => {
    if (!user?._id || user.isEmailVerified) return
    const handleVerification = (event) => {
      if (event.key === `settl:email-verified:${user._id}`) void refreshSession()
    }
    window.addEventListener('storage', handleVerification)
    return () => window.removeEventListener('storage', handleVerification)
  }, [user?._id, user?.isEmailVerified, refreshSession])

  useEffect(() => {
    localStorage.removeItem('settl_user') // Clear profiles cached by earlier versions.
    let isActive = true

    axios.get('/auth/me')
      .then(({ data }) => {
        if (!isActive) return
        const safeUser = withoutToken(data)
        setUser(safeUser)
        setAuthError('')
      })
      .catch((error) => {
        if (!isActive) return
        if (error.response?.status === 401) {
          setUser(null)
          setAuthError('')
          return
        }
        setAuthError('We could not verify your session. Check your connection and try again.')
      })
      .finally(() => {
        if (isActive) setIsAuthLoading(false)
      })

    return () => {
      isActive = false
    }
  }, [])

  const login = useCallback((userData) => {
    const safeUser = withoutToken(userData)
    if (safeUser) {
      setUser(safeUser)
    } else {
      setUser(null)
    }
    setAuthError('')
    setLogoutError('')
    setIsAuthLoading(false)
  }, [])

  const logout = useCallback(async () => {
    if (logoutPending.current) return false
    logoutPending.current = true
    setSigningOut(true)
    setLogoutError('')
    try {
      await axios.post('/auth/logout', undefined, { timeout: 10000 })
    } catch {
      setLogoutError('Could not sign out. Please try again.')
      return false
    } finally {
      logoutPending.current = false
      setSigningOut(false)
    }

    sessionStorage.removeItem('settl_tips')
    sessionStorage.removeItem('settl_tip_index')
    setUser(null)
    setAuthError('')
    setIsAuthLoading(false)
    return true
  }, [])

  const markEmailVerified = useCallback(() => {
    setUser(current => {
      if (!current) return current
      const updated = { ...current, isEmailVerified: true }
      return updated
    })
  }, [])

  return (
    <AuthContext.Provider value={{
      user,
      isAuthLoading,
      authError,
      logoutError,
      signingOut,
      refreshSession,
      retrySession,
      login,
      logout,
      markEmailVerified,
    }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
