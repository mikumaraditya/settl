import { useEffect, useEffectEvent, useRef, useState } from 'react'
import axios from '../api/axios'

const googleScriptUrl = 'https://accounts.google.com/gsi/client'
const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID
const isConfigured = Boolean(clientId && clientId !== '1013725458908-mockclient.apps.googleusercontent.com')

export default function GoogleLoginButton({ onLoginSuccess, linking = false }) {
  const buttonRef = useRef(null)
  const containerRef = useRef(null)
  const [error, setError] = useState('')
  const [scriptLoaded, setScriptLoaded] = useState(!!window.google?.accounts?.id)
  const [scriptFailed, setScriptFailed] = useState(false)
  const [containerWidth, setContainerWidth] = useState(320)
  const [retryTrigger, setRetryTrigger] = useState(0)

  const handleCredentialResponse = useEffectEvent(async (response) => {
    try {
      setError('')
      const { data } = await axios.post(linking ? '/auth/link-google' : '/auth/google', {
        token: response.credential,
      })
      onLoginSuccess?.(data, response.credential)
    } catch (err) {
      setError(err.response?.data?.message || 'Google Login failed')
    }
  })

  const clampedWidth = Math.max(200, Math.min(400, containerWidth))

  useEffect(() => {
    if (!isConfigured) return
    if (window.google?.accounts?.id) {
      const ready = setTimeout(() => {
        setScriptFailed(false)
        setScriptLoaded(true)
      }, 0)
      return () => clearTimeout(ready)
    }

    let script = document.querySelector(`script[src="${googleScriptUrl}"]`)
    if (retryTrigger > 0 && script) {
      script.remove()
      script = null
    }
    const onLoad = () => {
      setScriptLoaded(!!window.google?.accounts?.id)
      setScriptFailed(!window.google?.accounts?.id)
    }
    const onFailure = () => setScriptFailed(true)
    const isNew = !script
    if (!script) {
      script = document.createElement('script')
      script.src = googleScriptUrl
      script.async = true
      script.defer = true
    }
    script.addEventListener('load', onLoad)
    script.addEventListener('error', onFailure)
    if (isNew) document.head.appendChild(script)
    const timeout = setTimeout(() => {
      if (!window.google?.accounts?.id) onFailure()
    }, 15000)

    return () => {
      script.removeEventListener('load', onLoad)
      script.removeEventListener('error', onFailure)
      clearTimeout(timeout)
    }
  }, [retryTrigger])

  useEffect(() => {
    if (!containerRef.current) return

    const el = containerRef.current
    setContainerWidth(el.offsetWidth || 320)

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentBoxSize?.[0]?.inlineSize || entry.contentRect.width
        if (width) {
          setContainerWidth(Math.floor(width))
        }
      }
    })

    resizeObserver.observe(el)
    return () => resizeObserver.disconnect()
  }, [])

  useEffect(() => {
    const buttonNode = buttonRef.current
    if (!isConfigured || !scriptLoaded || !buttonNode || !window.google?.accounts?.id) return

    try {
      buttonNode.innerHTML = ''

      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: response => handleCredentialResponse(response),
        auto_select: false,
        use_fedcm_for_button: true,
      })

      window.google.accounts.id.renderButton(
        buttonNode,
        {
          theme: 'outline',
          size: 'large',
          text: linking ? 'signin_with' : 'continue_with',
          shape: 'rectangular',
          width: clampedWidth,
          logo_alignment: 'center',
        }
      )
    } catch {
      const failed = setTimeout(() => setError('Google Sign-In initialization failed'), 0)
      return () => clearTimeout(failed)
    }
  }, [scriptLoaded, clampedWidth, retryTrigger, linking])

  return (
    <div className="login-google" ref={containerRef}>
      {!isConfigured ? (
        <p className="login-google-message">{linking ? 'Google linking is unavailable.' : 'Google sign-in is unavailable. You can sign in with email below.'}</p>
      ) : scriptFailed ? (
        <div className="login-google-message" role="status">
          Google sign-in could not load.{' '}
          <button type="button" onClick={() => {
            setScriptFailed(false)
            setRetryTrigger(previous => previous + 1)
          }}>Try again</button>
        </div>
      ) : !scriptLoaded ? (
        <p className="login-google-message" role="status">Loading Google sign-in…</p>
      ) : (
        <div ref={buttonRef} className="login-google-button" style={{ width: clampedWidth }} />
      )}
      {error && <p className="login-error" role="alert">{error}</p>}
    </div>
  )
}
