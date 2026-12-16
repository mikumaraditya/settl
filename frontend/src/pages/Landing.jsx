import { Link } from 'react-router-dom'
import BrandMark from '../components/BrandMark'
import LandingHero from '../components/LandingHero'
import ThemeToggle from '../components/ThemeToggle'
import './Landing.css'

const featureGroups = [
  {
    eyebrow: 'Share clearly',
    title: 'The whole group, on the same page.',
    description: 'Keep the people, costs, and context for each shared plan together.',
    features: [
      ['groups', 'Groups for real life', 'Organize a trip, home, or dinner with invited members and clear ownership.'],
      ['receipt_long', 'Flexible expense splits', 'Split equally, by percentage, or by exact amount. Edit or remove eligible expenses and keep the activity trail visible.'],
      ['account_balance_wallet', 'Balances you can explain', 'See what you owe and what you’re owed. Open the breakdown to trace each amount to expense shares and confirmed payments.'],
      ['chat', 'Chat in context', 'Talk with the group where the expenses live. Messages stay available when you return or reconnect.'],
    ],
  },
  {
    eyebrow: 'Settle confidently',
    title: 'A payment stays clear until it’s confirmed.',
    description: 'Settl records what people report, while your bank or UPI app handles the transfer.',
    features: [
      ['qr_code_2', 'Pay with your UPI app', 'Review who you’re paying and how much, then open a UPI app or scan a QR code. Partial payments are supported.'],
      ['fact_check', 'Recipient confirmation', 'The recipient checks their account and confirms the amount received. Unconfirmed transfers stay separate from settled balances.'],
      ['history', 'Recoverable payment history', 'Review declined or expired attempts, resume saved transfers, and use references to help prevent duplicate credits.'],
      ['summarize', 'Group statements', 'See expenses, confirmed payments, awaiting confirmations, and the resulting member balances in a read-only statement.'],
    ],
  },
  {
    eyebrow: 'Stay in the loop',
    title: 'Important updates, without the noise.',
    description: 'Keep the next action and the group’s history easy to find.',
    features: [
      ['notifications_active', 'Needs your attention', 'See payment requests, confirmations, rejections, and reminders for amounts still unpaid after seven days.'],
      ['timeline', 'Group activity', 'Find expense edits and payment events in the group they belong to. Alerts stay focused on items that need a response.'],
      ['shield_person', 'Flexible, secure access', 'Sign in with email and password or Google. Email verification protects collaboration and payments; account recovery uses expiring links.'],
    ],
  },
]

const steps = [
  ['Create a group', 'Invite the people sharing the cost and keep each plan in its own space.'],
  ['Add expenses', 'Record who paid, choose who shares it, and set the split that fits.'],
  ['Settle and follow through', 'Review balances, pay with your usual UPI app, and let the recipient confirm what arrived.'],
]

const questions = [
  ['Do I need to install anything?', 'No. Settl works in your browser. Your group members need Settl accounts, and you use your usual UPI app if you choose to pay through UPI.'],
  ['Does Settl move or verify money?', 'No. The transfer happens in your UPI app or bank. Settl records a reported payment, and the recipient confirms it after checking their account.'],
  ['Can I pay part of what I owe?', 'Yes. Record a partial payment. Once the recipient confirms it, the remaining balance stays visible.'],
  ['Who can see a Group Statement?', 'Only members with access to that group can open its read-only statement. It shows confirmed payments separately from transfers awaiting confirmation.'],
  ['What can Finn help with?', 'Finn is an optional AI financial mentor for budgeting, saving, debt, and investing basics. It is educational and does not access your bank or move money.'],
]

const navigation = [['features', 'Features'], ['how-it-works', 'How it works'], ['finn', 'Finn'], ['faq', 'FAQ']]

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

function FeatureCard({ icon, title, description }) {
  return (
    <article className="landing-feature">
      <span className="landing-feature-icon"><span className="material-symbols-outlined" aria-hidden="true">{icon}</span></span>
      <h3>{title}</h3>
      <p>{description}</p>
    </article>
  )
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

        <section id="features" className="landing-wrap landing-band landing-features" aria-labelledby="landing-features-title">
          <div className="landing-section-heading landing-features-heading">
            <span className="landing-eyebrow">One place for shared spending</span>
            <h2 id="landing-features-title">From the first expense to the final rupee.</h2>
            <p>Settl brings your shared costs, payment follow-through, and group conversations into one clear view.</p>
          </div>
          {featureGroups.map((group, index) => (
            <section className={`landing-feature-group landing-feature-group-${index + 1}`} key={group.eyebrow} aria-labelledby={`feature-group-${index}`}>
              <header className="landing-feature-group-heading">
                <div><span className="landing-eyebrow">{group.eyebrow}</span><h3 id={`feature-group-${index}`}>{group.title}</h3></div>
                <p>{group.description}</p>
              </header>
              <div className="landing-feature-grid">
                {group.features.map(([icon, title, description]) => <FeatureCard key={title} icon={icon} title={title} description={description} />)}
              </div>
            </section>
          ))}
        </section>

        <section id="how-it-works" className="landing-wrap landing-band" aria-labelledby="landing-steps-title">
          <div className="landing-steps">
            <div className="landing-section-heading">
              <span className="landing-eyebrow">A simple shared routine</span>
              <h2 id="landing-steps-title">Make the group plan. Keep the money clear.</h2>
              <p id="scenarios">For weekends away, shared homes, and the group dinner.</p>
            </div>
            <ol className="landing-step-list">
              {steps.map(([title, description]) => (
                <li key={title}><div><h3>{title}</h3><p>{description}</p></div></li>
              ))}
            </ol>
          </div>
        </section>

        <section id="finn" className="landing-wrap landing-band" aria-labelledby="landing-finn-title">
          <div className="landing-finn">
            <div className="landing-finn-art" aria-hidden="true">
              <span className="landing-finn-orbit landing-finn-orbit-one" />
              <span className="landing-finn-orbit landing-finn-orbit-two" />
              <span className="landing-finn-spark material-symbols-outlined">auto_awesome</span>
              <span className="landing-finn-bubble landing-finn-bubble-one">Build a budget</span>
              <span className="landing-finn-bubble landing-finn-bubble-two">Plan a savings goal</span>
              <span className="landing-finn-face"><span className="material-symbols-outlined">support_agent</span></span>
            </div>
            <div className="landing-finn-copy">
              <span className="landing-eyebrow">Meet Finn</span>
              <h2 id="landing-finn-title">A little more confidence with money.</h2>
              <p>Open Settl’s optional AI financial mentor from any signed-in page. Ask about budgeting, building savings, paying down debt, or investing basics.</p>
              <ul>
                <li><span className="material-symbols-outlined" aria-hidden="true">check_circle</span>Practical explanations and planning tools</li>
                <li><span className="material-symbols-outlined" aria-hidden="true">check_circle</span>Financial memory starts off and requires your consent</li>
                <li><span className="material-symbols-outlined" aria-hidden="true">check_circle</span>No bank access, live market data, or money movement</li>
              </ul>
              <p className="landing-finn-note">Finn is for financial education, not personalized investment, tax, or legal advice.</p>
            </div>
          </div>
        </section>

        <section id="faq" className="landing-wrap landing-band landing-faq" aria-labelledby="landing-faq-title">
          <div className="landing-section-heading"><span className="landing-eyebrow">Good to know</span><h2 id="landing-faq-title">Common questions</h2></div>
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
            <div><span className="landing-eyebrow">Less chasing. More clarity.</span><h2 id="landing-start-title">Ready to split your first bill?</h2></div>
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
