import './LoadingSkeleton.css'

export function Skeleton({ className = '' }) {
  return <span className={`loading-shimmer ${className}`} aria-hidden="true" />
}

export function SkeletonRows({ label, count = 3 }) {
  return (
    <div role={label ? 'status' : undefined}>
      {label && <span className="sr-only">{label}</span>}
      <div className="loading-rows" aria-hidden="true">
        {Array.from({ length: count }, (_, index) => (
          <div className="loading-row" key={index}>
            <Skeleton className="loading-tile" />
            <div className="loading-lines">
              <Skeleton className="loading-line" />
              <Skeleton className="loading-line loading-short" />
            </div>
            <Skeleton className="loading-amount" />
          </div>
        ))}
      </div>
    </div>
  )
}

export default function LoadingSkeleton({ label = 'Checking your session…' }) {
  return (
    <main className="app-page loading-screen" role="status">
      <span className="sr-only">{label}</span>
      <div className="loading-screen-body" aria-hidden="true">
        <header className="loading-screen-header">
          <Skeleton className="loading-title" />
          <Skeleton className="loading-line loading-short" />
        </header>
        <div className="loading-screen-grid">
          <div className="app-card loading-panel"><SkeletonRows count={2} /></div>
          <div className="app-card loading-panel"><SkeletonRows count={2} /></div>
        </div>
      </div>
    </main>
  )
}
