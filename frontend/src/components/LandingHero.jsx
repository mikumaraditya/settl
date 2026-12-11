import { Link } from 'react-router-dom'

export default function LandingHero() {
  return (
    <section className="landing-wrap landing-hero" aria-labelledby="landing-title">
      <div className="landing-hero-copy">
        <h1 id="landing-title">Split the bill.<br /><span>Keep the<br className="landing-hero-break" /> good part.</span></h1>
        <p>Track group expenses, see who owes whom, and settle through UPI. From a weekend away to a quick dinner with friends.</p>
        <div className="landing-hero-actions">
          <Link className="landing-button landing-button-primary" to="/register">Get started <span className="material-symbols-outlined" aria-hidden="true">arrow_forward</span></Link>
          <a className="landing-button landing-button-outline" href="#how-it-works">See how it works</a>
        </div>
      </div>
      <figure className="landing-hero-image">
        <img src="/settl-shared-table.jpg" alt="Friends sharing a meal around a table" width="960" height="960" fetchPriority="high" />
      </figure>
    </section>
  )
}
