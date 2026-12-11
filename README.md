# Settl

Settl is a full-stack expense-sharing app for roommates, trips, and friends. It answers three recurring questions after a shared expense. Who paid, what does each person owe, and which repayments have actually arrived?

Users split expenses in Indian rupees, track their balances, and settle through their own UPI app. Settl generates payment details and records the participants’ decisions. The bank transfer happens outside Settl.

[Existing hosted Settl app](https://settl-zeta.vercel.app/) · The hosted version follows its deployment. Use the local setup below to review this checkout.

## What you can do

- Create groups, invite verified members, and manage membership and ownership.
- Add, correct, and delete eligible expenses. Split a bill equally, by exact amounts, or by percentage.
- See what to pay and receive, inspect the expenses and confirmed payments behind a balance, and share a member-only Group Statement.
- Record a payment, review it as the recipient, or resolve an expired attempt. Pending and confirmed payments are displayed separately.
- Chat in a group, view transaction history in Group Activity, and catch up on persistent payment alerts.
- Sign in by email and password or with Google. Email signup opens a private workspace immediately, with verification required before collaboration or payment actions.
- Learn budgeting, saving, debt, and investing basics with **Finn**, an optional Gemini-powered financial mentor.

## Screenshots

The screenshots use synthetic accounts and expenses from an isolated local database.

![Settl dashboard in light mode](docs/screenshots/dashboard-light.png)

![Settl group in dark mode on mobile](docs/screenshots/group-mobile-dark.png)

## Architecture

The React 19 frontend uses Vite, React Router, Axios, Tailwind CSS, and Socket.IO. The Node.js and Express backend uses MongoDB through Mongoose, with optional Redis for shared rate limits and cross-instance events. Nodemailer handles account email.

```mermaid
flowchart LR
    Browser["React browser app"] -->|"HTTP API with session cookie"| API["Express API"]
    Browser <-->|"Socket.IO with session ticket"| Live["Socket.IO server"]
    API -->|"Groups, ledger, alerts, sessions, email jobs"| Mongo[("MongoDB")]
    API -->|"Cross-instance rate limits"| Redis[("Optional Redis")]
    Live <-->|"Cross-instance events"| Redis
    API -->|"Account email"| SMTP["SMTP provider"]
    API -->|"Verify Google credential"| Google["Google Identity"]
    API -->|"Bounded chat context and authorized tool results"| Gemini["Google Gemini for Finn"]
    Browser -->|"UPI link or QR code"| UPI["User's UPI app"]
```

- `frontend/src` contains the application pages, shared components, and HTTP and Socket.IO clients.
- `backend/src` contains API routes, authorization middleware, data models, and services.
- `backend/test` contains API integration and business-rule tests. GitHub Actions runs linting, the tests, the frontend build, and dependency audits.

### How balances are calculated

Calculations use integer paise. Each expense credits its payer for the total and debits each selected person for their share. Exact amounts must sum to the expense total. Equal splits distribute leftover paise one at a time. Percentage splits allocate whole paise first and give any remainder to the largest fractional shares.

Each confirmed payment reduces the sender’s debt and the recipient’s credit by the same amount. For example, if A pays ₹300 split equally with B and C, A is due ₹200 and B and C each owe ₹100. Once B’s ₹100 payment is confirmed, only C owes ₹100. A pending payment reserves the amount in Settle Up while its recipient reviews it. The Group Statement lists it separately from confirmed payments.

The simplifier sorts net creditors and debtors by amount, then pairs them greedily. Every match clears at least one participant’s remaining balance. The output uses at most one fewer transfer than the number of people with nonzero balances, with deterministic tie-breaking. The algorithm offers a practical simplified plan without attempting an exhaustive search for the absolute fewest transfers.

### UPI recording and recovery

1. The payer opens Settle Up, checks the recipient and amount, and opens a UPI app or scans a QR code.
2. The payer records the completed transfer using its bank reference. Prepared transfers are saved on the server so they can be resumed after sign-in.
3. The recipient independently checks their bank or UPI app, then confirms receipt or marks the transfer as unreceived. Only a confirmation updates the ledger.
4. An expired request remains available for review. Transfer references help prevent a confirmed transfer from being credited twice, including across groups.

### Authentication, authorization, and real time

- Passwords are hashed with bcrypt. Sessions use expiring JWTs in HTTP-only cookies. Sign-out revokes the current session, and changes to credentials revoke earlier sessions.
- Email verification and password recovery use expiring, single-use links. Google credentials are validated on the server, and existing account linking requires proof of ownership.
- The API checks group access and membership for protected data and actions. Browser writes enforce a trusted origin and a request header. Socket connections use short-lived tickets issued to authenticated, verified sessions.
- Events go to group rooms or private account rooms. Chat history and payment alerts are saved in MongoDB, so clients can catch up after reconnecting. Redis distributes live events when more than one backend instance is running.
- Retry keys protect expense creation and chat from duplicate writes. Critical group mutations use a short-lived ownership lease, and recoverable activity records preserve expense edits and payment confirmations through interruptions.

## Run locally

Use Node.js 22.13 or later in the Node 22 line, npm, and a local MongoDB instance. Run these commands from the repository root:

```sh
npm ci --prefix backend
npm ci --prefix frontend
```

Copy [backend/.env.example](backend/.env.example) to `backend/.env` and [frontend/.env.example](frontend/.env.example) to `frontend/.env`. Generate a local secret with `node -p "require('node:crypto').randomBytes(32).toString('hex')"` and set it as `JWT_SECRET`.

```sh
# Terminal 1
npm --prefix backend run dev

# Terminal 2
npm --prefix frontend run dev
```

Open [localhost:5173](http://localhost:5173). Create an account and try a private group and an expense. To demonstrate collaboration, configure email and verify two test accounts. Invite one account from the other, add a shared expense, and compare Settle Up with the Group Statement. Keep the two accounts in separate browser profiles so they maintain separate sessions.

### Environment variables

Keep secrets in local ignored files or in the deployment environment. The examples contain placeholders.

| Location | Variables | Purpose |
| --- | --- | --- |
| Backend | `MONGO_URI`, `JWT_SECRET`, `FRONTEND_URL` | Database, session signing, and the browser origin used for CORS and account email links |
| Backend | `HOST`, `PORT` | Listen address and port. The local frontend proxy expects port 5000 by default |
| Backend tests | `MONGO_URI_TEST` | Separate test database ending in `_test`. The suite creates and drops isolated fixture databases |
| Both | `GOOGLE_CLIENT_ID` and `VITE_GOOGLE_CLIENT_ID` | Same Google web client ID in both apps. The Google client must allow the frontend origin |
| Backend | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM` | SMTP settings for email verification and password recovery |
| Backend | `GMAIL_USER`, `GMAIL_APP_PASSWORD` | Gmail alternative when an SMTP host is absent |
| Backend | `REDIS_URL`, `RATE_LIMIT_STORE` | Optional Redis for cross-instance events and rate limiting. With Redis absent, both are process-local |
| Frontend | `VITE_API_URL` | Backend origin. Production HTTP requests route through the frontend origin so session cookies stay first-party |
| Staging | `SETTL_STAGING_BACKEND_URL`, `STAGING_MONGO_URI`, `STAGING_JWT_SECRET`, `STAGING_FRONTEND_URL`, optional `STAGING_REDIS_URL` | Separate frontend target, database ending in `_staging`, session secret, frontend origin, and Redis |

For staging, start the backend with `node server.js --staging` from `backend` and start Vite with `--mode staging` from `frontend`. Preview builds also require a staging backend origin. Production validates the HTTPS frontend origin and requires a signing secret of at least 32 bytes.

### Quality checks

```sh
npm --prefix backend run check
npm --prefix frontend run check
npm --prefix backend audit
npm --prefix frontend audit
```

The tests cover authentication, group and expense permissions, paise allocation, idempotent retries, payment lifecycles and recovery, alerts, chat, and an end-to-end API journey. The shared Redis integration test runs when `REDIS_URL` is set and `RATE_LIMIT_STORE=redis`.

## Finn financial mentor

Open **Finn** using the floating button on any signed-in workspace page. You can ask for a budget, savings plan, debt explanation, or an introduction to investing before completing a profile or verifying email. Finn provides financial education. It has no live market data, transaction access, or ability to change the shared ledger.

### Configure Gemini

Set `GEMINI_API_KEY` in the backend’s ignored `.env` (or the backend service environment) and restart the backend. `FINN_MODEL` is optional and defaults to `gemini-3.5-flash-lite`. For staging, use the staging backend environment and a separate provider key. The frontend receives no provider credentials. Without a key, the Finn page explains that chat is unavailable while the rest of Settl remains available.

Finn uses Google’s `@google/genai` SDK. Express authenticates and limits requests, streams text over SSE, and validates tool calls. In addition to basic budgeting, savings and EMI tools, Finn can assess purchase affordability, compare avalanche and snowball debt payoff, estimate spending reductions and usable salary increments, calculate net worth, and compare nominal and inflation-adjusted investment scenarios. Results show their assumptions. Scenario projections include an optional asset fee and exclude taxes.

### Knowledge and practical guidance

The [Finn library](backend/src/services/finn/knowledge/library.js) holds 12 modules and a dated registry of official sources. It covers money fundamentals, budgets, everyday savings, emergency funds, debt, banking, investments, wealth, insurance, Indian salary and taxes, scams, and career decisions. Each module includes concepts, an example, a practical step and cautions.

Server-side keyword retrieval ranks the current question and uses the previous non-private question for short follow-ups. It adds up to three reviewed lesson excerpts, at most 2,800 characters, and prioritizes relevant calculator declarations. Finn answers definitions directly and uses constraints, trade-offs and a concrete next step for planning questions. Official reference links come from the registry and are saved with relevant replies. Finn provides a curated educational library. Live tax rules, rates, prices and eligibility still require checking the official source for the applicable date. [RBI financial education](https://rbi.org.in/financialeducation/Home.aspx), [SEBI investor education](https://investor.sebi.gov.in/moneymatters.html), [Income Tax Department](https://www.incometax.gov.in/iec/foportal/help/individual/return-applicable-1)

Common scams asking users to enter a UPI PIN to receive money use a fixed protective answer, including advice to contact the bank promptly after a suspicious PIN entry. [NPCI UPI FAQ](https://www.npci.org.in/what-we-do/upi/faqs), [RBI fraud reporting directions](https://www.rbi.org.in/scripts/Bs_viewcontent.aspx?Id=4922)

### Profile, records, and privacy

- Financial memory starts off. With consent, Finn can read the relevant fields, goals, monthly plans and latest saved check-in. A check-in can record the amount saved in a month and a next action. Finn can compare progress with the plan and propose an adjustment. Only an explicit save updates memory. Fields and goals can be removed individually. Turning off memory and saving clears both.
- Connecting Settl records requires a verified email and separate consent. Each reply also requires selecting **Use my Settl records for this reply**. The three-completed-month review separates personal expense shares from amounts advanced for others and flags recurring or unusually large shares for review. These patterns require user context. Only current groups are queried, and tool results omit item descriptions, group names, emails, UPI IDs and bank references.
- Chat history in Settl is separate from memory. You can delete one conversation or all conversations. Deletion removes Settl’s stored copy. Google handles any data it has already received under its own terms. Use synthetic data for demos. Review how paid and unpaid services handle submitted content. [Gemini data terms](https://ai.google.dev/gemini-api/terms)
- Finn keeps up to 20 conversations and 30 replies per conversation. Up to five recent non-sensitive turns form the context. Replies that used saved financial details or ledger data stay in chat history without being reused as model context. The backend allows up to 20 reply attempts per 24 hours per account, limits tool calls to four per reply, and sets a generation deadline.

### Test and estimate costs

Run `npm --prefix backend run test:finn` with the same isolated MongoDB setup as the other backend tests. This covers retrieval across the [15 financial scenarios](backend/test/fixtures/finnMentorScenarios.mjs), deterministic calculations and privacy, and uses mocked Gemini for pipeline tests. The frontend uses Settl’s existing lint and build commands. Keep any live model evaluation synthetic and separate from normal tests.

At Google’s listed standard paid rate for Gemini 3.5 Flash-Lite ($0.30 per million text input tokens and $2.50 per million output tokens), a reply with 1,000 input and 350 output tokens costs about **$1.18 per 1,000 replies**. A tool-assisted reply totaling 2,500 input and 550 output tokens across calls costs about **$2.13 per 1,000 replies**. These are illustrative USD estimates before tax. The output totals include thinking tokens. Context and tool rounds affect actual usage. [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite)

## Limitations and future improvements

- The recipient verifies UPI transfers externally. Bank references are entered by users, and Settl has no bank verification or fund custody.
- Email delivery and Google sign-in depend on the deployment’s provider configuration. The local test suite uses captured email flows and mocked Google credentials.
- The dashboard requests summaries per group. A batched summary endpoint is a practical next step if accounts begin to manage many groups.
- A small browser smoke test in CI would complement the API suite when the project changes frequently.

[MIT License](LICENSE)
