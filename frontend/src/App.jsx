import { Routes, Route, Navigate, useParams, useSearchParams } from 'react-router-dom'
import { useAuth } from './context/AuthContext'
import Login from './pages/Login'
import Register from './pages/Register'
import Dashboard from './pages/Dashboard'
import GroupDetail from './pages/GroupDetail'
import GroupStatement from './pages/GroupStatement'
import SettleUp from './pages/SettleUp'
import VerifyEmail from './pages/VerifyEmail'
import { ForgotPassword, ResetPassword } from './pages/PasswordRecovery'
import Profile from './pages/Profile'
import Landing from './pages/Landing'
import Groups from './pages/Groups'
import Alerts from './pages/Alerts'
import LoadingSkeleton from './components/LoadingSkeleton'
import AuthenticatedWorkspace from './components/FinnWidget'

function LoadingRedirect({ to }) {
  return (
    <>
      <LoadingSkeleton label="Opening the next page…" />
      <Navigate to={to} replace />
    </>
  )
}

const AuthErrorState = ({ onRetry }) => (
  <main className="app-page min-h-screen flex items-center justify-center p-6">
    <section className="app-card w-full max-w-md p-6 text-center" role="alert">
      <span className="material-symbols-outlined text-3xl app-muted" aria-hidden="true">wifi_off</span>
      <h1 className="text-lg font-bold mt-3">Could not verify your session</h1>
      <p className="text-sm app-muted mt-2">Check your internet connection and try again. Your account has not been signed out.</p>
      <button type="button" onClick={onRetry} className="app-button-primary mt-5">Try again</button>
    </section>
  </main>
)

const ProtectedRoute = ({ children, signInTo = '/login' }) => {
  const { user, isAuthLoading, authError, retrySession } = useAuth()

  if (isAuthLoading) return <LoadingSkeleton />
  if (authError) return <AuthErrorState onRetry={retrySession} />

  return user ? children : <LoadingRedirect to={signInTo} />
}

function StatementRoute() {
  const { id } = useParams()
  return <ProtectedRoute signInTo={'/login?statement=' + encodeURIComponent(id)}><GroupStatement key={id} id={id} /></ProtectedRoute>
}

function GroupRoute({ Page }) {
  const { id } = useParams()
  return <ProtectedRoute><Page key={id} /></ProtectedRoute>
}

function AccountEntryRoute({ children }) {
  const { user, isAuthLoading } = useAuth()
  if (isAuthLoading) return <LoadingSkeleton />
  return user ? <LoadingRedirect to="/dashboard" /> : children
}

const RootRoute = () => {
  const { user, isAuthLoading, authError, refreshSession } = useAuth()

  if (isAuthLoading) return <LoadingSkeleton />
  if (authError) return <AuthErrorState onRetry={refreshSession} />

  return user ? <LoadingRedirect to="/dashboard" /> : <Landing />
}

function LegacyActivityRoute() {
  const [params] = useSearchParams()
  const group = params.get('type') === 'expenses' && params.get('group')
  return <LoadingRedirect to={group ? `/group/${encodeURIComponent(group)}?tab=activity` : '/alerts'} />
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<AccountEntryRoute><Login /></AccountEntryRoute>} />
      <Route path="/register" element={<AccountEntryRoute><Register /></AccountEntryRoute>} />
      <Route path="/verify-email" element={<VerifyEmail />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route element={<AuthenticatedWorkspace />}>
        <Route path="/" element={<RootRoute />} />
        <Route path="/activity" element={<LegacyActivityRoute />} />
        <Route path="/dashboard" element={<ProtectedRoute><Dashboard /></ProtectedRoute>} />
        <Route path="/groups" element={<ProtectedRoute><Groups /></ProtectedRoute>} />
        <Route path="/alerts" element={<ProtectedRoute><Alerts /></ProtectedRoute>} />
        <Route path="/group/:id" element={<GroupRoute Page={GroupDetail} />} />
        <Route path="/group/:id/statement" element={<StatementRoute />} />
        <Route path="/settle/:id" element={<GroupRoute Page={SettleUp} />} />
        <Route path="/profile" element={<ProtectedRoute><Profile /></ProtectedRoute>} />
        <Route path="/finn" element={<ProtectedRoute><Dashboard /></ProtectedRoute>} />
      </Route>
      <Route path="*" element={<LoadingRedirect to="/" />} />
    </Routes>
  )
}
