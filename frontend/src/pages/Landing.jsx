import { Link } from 'react-router-dom'
import BrandMark from '../components/BrandMark'
import LandingHero from '../components/LandingHero'
import ThemeToggle from '../components/ThemeToggle'
import './Landing.css'

const features = [
  ['group', 'A place for every group', 'Keep trip expenses, rent, and shared meals in separate groups. Everyone can see the same ledger.'],
  ['call_split', 'A split that fits the bill', 'Divide a bill equally, set percentages, or enter the exact amount each person owes.'],
  ['qr_code_2', 'Settle through UPI', 'Open your UPI app or scan a QR code. Record the payment in Settl so the receiver can confirm it.'],
]

const steps = [
  ['Create a group', 'Add people using the email addresses they used to sign up for Settl.'],
  ['Add an expense', 'Enter the amount, choose who’s sharing it, and pick how to split it.'],
  ['Settle the balance', 'See who needs to pay whom, then record each payment for the receiver to confirm.'],
]

const questions = [
  ['Do I need to install anything?', 'Settl works in your browser. Everyone in your group needs a Settl account, and you’ll use your usual UPI app if you choose to pay via UPI.'],
  ['Does Settl move money?', 'The transfer happens in your UPI app or bank. Settl records that a payment was reported and lets the receiver confirm it.'],
  ['Can I pay part of my balance?', 'Yes. Enter the amount you’re paying when you settle up. The remaining balance stays visible after the receiver confirms the payment.'],
]

const navigation = [['features', 'Features'], ['how-it-works', 'How it works'], ['faq', 'FAQ']]

function Brand() {
  return (
    <Link to="/" className="landing-brand" aria-label="Settl home">
      <span className="landing-brand-icon"><BrandMark size={22} /></span>
      <span>settl<span>.</span></span>
    </Link>
  )
}

function LandingNavLinks() {
  return navigation.map(([id, label]) => <a key={id} href={'#' + id}>{label}</a>)
}

export default function Landing() {
  return (
    <div className="landing-page">
      <a className="landing-skip" href="#landing-main">Skip to content</a>
      <header className="landing-nav">
        <div className="landing-wrap landing-nav-inner">
          <Brand />
          <nav className="landing-nav-links" aria-label="Main navigation"><LandingNavLinks /></nav>
          <div className="landing-nav-actions">
            <ThemeToggle className="landing-theme-toggle" />
            <Link className="landing-sign-in" to="/login">Sign in</Link>
            <Link className="landing-button landing-button-primary landing-nav-start" to="/register">Get started</Link>
          </div>
        </div>
      </header>

      <main id="landing-main">
        <LandingHero />

        <section id="features" className="landing-wrap landing-band" aria-labelledby="landing-features-title">
          <div className="landing-section-heading">
            <h2 id="landing-features-title">Shared expenses, made clear.</h2>
            <p>From the first receipt to the last repayment.</p>
          </div>
          <div className="landing-feature-grid">
            {features.map(([icon, title, description]) => (
              <article className="landing-feature" key={title}>
                <span className="landing-feature-icon"><span className="material-symbols-outlined" aria-hidden="true">{icon}</span></span>
                <h3>{title}</h3>
                <p>{description}</p>
              </article>
            ))}
          </div>
        </section>

        <section id="how-it-works" className="landing-wrap landing-band" aria-labelledby="landing-steps-title">
          <div className="landing-steps">
            <div className="landing-section-heading">
              <h2 id="landing-steps-title">From one bill to settled up.</h2>
              <p id="scenarios">For weekends away, shared homes, and the group dinner.</p>
            </div>
            <ol className="landing-step-list">
              {steps.map(([title, description]) => (
                <li key={title}><div><h3>{title}</h3><p>{description}</p></div></li>
              ))}
            </ol>
          </div>
        </section>

        <section id="faq" className="landing-wrap landing-band landing-faq" aria-labelledby="landing-faq-title">
          <div className="landing-section-heading"><h2 id="landing-faq-title">Common questions</h2></div>
          <div className="landing-faq-list">
            {questions.map(([question, answer]) => (
              <details key={question}>
                <summary>{question}<span className="material-symbols-outlined" aria-hidden="true">add</span></summary>
                <p>{answer}</p>
              </details>
            ))}
          </div>
        </section>

        <section className="landing-wrap landing-band" aria-labelledby="landing-start-title">
          <div className="landing-cta">
            <h2 id="landing-start-title">Ready to split your first bill?</h2>
            <Link className="landing-button landing-button-primary" to="/register">
              Get started <span className="material-symbols-outlined" aria-hidden="true">arrow_forward</span>
            </Link>
          </div>
        </section>
      </main>

      <footer className="landing-wrap landing-footer">
        <Brand />
        <nav aria-label="Footer navigation"><LandingNavLinks /></nav>
        <p>© {new Date().getFullYear()} Settl</p>
      </footer>
    </div>
  )
}
