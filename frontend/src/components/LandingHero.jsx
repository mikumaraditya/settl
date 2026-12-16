import { Link } from 'react-router-dom'

export default function LandingHero() {
  return (
    <section className="landing-wrap landing-hero" aria-labelledby="landing-title">
      <div className="landing-hero-copy">
        <span className="landing-eyebrow"><span className="landing-eyebrow-dot" />Shared expenses, without the awkward follow-up</span>
        <h1 id="landing-title">Good times together.<br /><span>Money made clear.</span></h1>
        <p>Track what the group spends, understand every balance, and follow payments through to confirmation — all in one place.</p>
        <div className="landing-hero-actions">
          <Link className="landing-button landing-button-primary" to="/register">Start a group <span className="material-symbols-outlined" aria-hidden="true">arrow_forward</span></Link>
          <a className="landing-button landing-button-outline" href="#features">Explore Settl</a>
        </div>
        <div className="landing-hero-points" aria-label="Settl highlights">
          <span><span className="material-symbols-outlined" aria-hidden="true">groups</span>Group expenses</span>
          <span><span className="material-symbols-outlined" aria-hidden="true">account_balance_wallet</span>Clear balances</span>
          <span><span className="material-symbols-outlined" aria-hidden="true">currency_rupee</span>UPI settlement</span>
        </div>
      </div>
      <figure className="landing-hero-image">
        <img src="/settl-shared-table.jpg" alt="Friends sharing a meal around a table" width="960" height="960" fetchPriority="high" />
        <figcaption className="landing-hero-card">
          <span className="landing-hero-card-label"><span className="landing-eyebrow-dot" />A clearer group balance</span>
          <span className="landing-hero-card-title">Weekend in Goa</span>
          <span className="landing-hero-card-balance">₹1,250 <small>to receive</small></span>
          <span className="landing-hero-card-footer"><span className="landing-hero-avatar">A</span><span className="landing-hero-avatar">R</span><span className="landing-hero-avatar">M</span><span>3 members · 8 expenses</span></span>
        </figcaption>
        <div className="landing-hero-sticker"><span className="material-symbols-outlined" aria-hidden="true">check_circle</span><span><strong>Payment confirmed</strong><small>Balance updated</small></span></div>
      </figure>
    </section>
  )
}
