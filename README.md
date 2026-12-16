<div align="center">

<a href="https://settl-zeta.vercel.app/">
  <img src="docs/banner.svg" alt="Settl — Split expenses in paise. Simplify debts greedily. Settle via UPI." width="100%" />
</a>

<br />
<br />

[![Live App](https://img.shields.io/badge/Live_Demo-settl--zeta.vercel.app-00885f?style=for-the-badge&logo=vercel&logoColor=white)](https://settl-zeta.vercel.app/)
[![CI](https://img.shields.io/github/actions/workflow/status/mikumaraditya/settl/ci.yml?branch=main&style=for-the-badge&logo=githubactions&logoColor=white&label=CI)](https://github.com/mikumaraditya/settl/actions/workflows/ci.yml)
[![Dependency Audit](https://img.shields.io/github/actions/workflow/status/mikumaraditya/settl/dependency-audit.yml?branch=main&style=for-the-badge&logo=npm&logoColor=white&label=Audit)](https://github.com/mikumaraditya/settl/actions/workflows/dependency-audit.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-12515a?style=for-the-badge)](LICENSE)

<p>
  <strong>A full-stack expense-sharing app for roommates, trips, and friends.</strong><br />
  Track who paid, calculate exact integer-paise splits, simplify group debts, and verify UPI repayments with real-time updates and <strong>Finn</strong>, an optional Gemini-powered financial mentor.
</p>

<p>
  <a href="https://settl-zeta.vercel.app/">Live App</a> •
  <a href="#features">Features</a> •
  <a href="#screenshots">Screenshots</a> •
  <a href="#architecture">Architecture</a> •
  <a href="#run-locally">Run Locally</a> •
  <a href="#finn-financial-mentor">Finn AI Mentor</a>
</p>

</div>

---

## Tech Stack

<div align="center">

![React](https://img.shields.io/badge/React_19-111827?style=for-the-badge&logo=react&logoColor=61DAFB)
![Vite](https://img.shields.io/badge/Vite_8-111827?style=for-the-badge&logo=vite&logoColor=646CFF)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS_4-111827?style=for-the-badge&logo=tailwindcss&logoColor=06B6D4)
![Node.js](https://img.shields.io/badge/Node.js_22-111827?style=for-the-badge&logo=nodedotjs&logoColor=5FA04E)
![Express](https://img.shields.io/badge/Express-111827?style=for-the-badge&logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-111827?style=for-the-badge&logo=mongodb&logoColor=47A248)
![Redis](https://img.shields.io/badge/Redis_(Optional)-111827?style=for-the-badge&logo=redis&logoColor=FF4438)
![Socket.IO](https://img.shields.io/badge/Socket.IO-111827?style=for-the-badge&logo=socketdotio&logoColor=white)
![Google Gemini](https://img.shields.io/badge/Google_Gemini-111827?style=for-the-badge&logo=googlegemini&logoColor=8E75B2)

</div>

---

## Features

Settl answers three recurring questions after every shared expense: **who paid**, **what each person owes**, and **which repayments have actually arrived**. Users split expenses in Indian rupees (`₹`), track balances, and settle externally through their own UPI app while Settl generates payment details and records participant confirmations.

| Area | Capabilities |
| :--- | :--- |
| **Groups & Access** | Create groups, invite verified members, and manage membership and ownership with server-side authorization. |
| **Flexible Expenses** | Add, edit, and delete eligible expenses split **equally**, by **exact amounts**, or by **percentage** using integer paise math. |
| **Greedy Debt Simplifier** | Inspect what to pay or receive, trace underlying expenses and confirmed payments, and export a member-only **Group Statement**. |
| **UPI Recording & Verification** | Generate UPI deep links / QR codes, record bank references, and let recipients independently confirm or reject receipt (pending vs. confirmed tracked separately). |
| **Real-Time Collaboration** | Live group chat, **Group Activity** history, and persistent payment alerts backed by MongoDB and Socket.IO (with optional Redis scaling). |
| **Auth & Security** | Email/password (bcrypt + verification links + password recovery) and Google Identity sign-in with HTTP-only JWT cookies and session revocation. |
| **Finn Financial Mentor** | Optional Gemini-powered assistant (`@google/genai`) with 12 financial education modules, deterministic calculators, SSE streaming, and explicit memory/record consent. |

> [!NOTE]
> The [hosted Settl app](https://settl-zeta.vercel.app/) follows its own deployment. Use the [local setup](#run-locally) below to review or develop against this checkout.

---

## Screenshots

> Synthetic accounts and expenses from an isolated local database.

<table>
  <tr>
    <td align="center" width="66%">
      <img src="docs/screenshots/dashboard-light.png" alt="Settl dashboard in light mode" />
      <br />
      <sub><strong>Dashboard (Light Mode)</strong> — Net balances, group summaries, and quick settlement actions</sub>
    </td>
    <td align="center" width="34%">
      <img src="docs/screenshots/group-mobile-dark.png" alt="Settl group in dark mode on mobile" />
      <br />
      <sub><strong>Group View (Mobile Dark Mode)</strong> — Expenses, Settle Up, and live group navigation</sub>
    </td>
  </tr>
</table>

---

## Architecture

The **React 19** frontend uses Vite, React Router, Axios, Tailwind CSS, and Socket.IO. The **Node.js / Express** backend uses MongoDB via Mongoose, optional Redis for shared rate limiting and cross-instance socket events, Nodemailer for account email, Google Identity for sign-in, and Google Gemini for Finn.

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

### Project Layout

```text
settl/
├── .github/workflows/       # CI checks (lint, tests, Redis test, frontend build) & dependency audits
├── backend/
│   ├── server.js            # Entry point (supports --staging)
│   ├── src/
│   │   ├── app.js           # Express app, middleware, CORS & origin checks
│   │   ├── socket.js        # Socket.IO server with short-lived auth tickets
│   │   ├── config/          # DB, Redis, rate-limit store, env setup
│   │   ├── middleware/      # Auth, group ownership/membership guards
│   │   ├── models/          # User, Group, Expense, Settlement, SettlementSchedule, Message, Notification, Finn, etc.
│   │   ├── routes/          # auth, groups, expenses, settlements, messages, notifications, finn
│   │   └── services/        # accountEmail, groupActivity, notifications, settlementReminderWorker, upiCredits, finn/
│   └── test/                # API integration, business-rule, and Finn test suites
├── docs/
│   ├── banner.svg           # Minimalist README header banner
│   └── screenshots/         # Light & dark mode UI screenshots
└── frontend/
    ├── src/
    │   ├── api/             # Axios HTTP & Socket.IO clients
    │   ├── components/      # GroupLedger, GroupActivity, GroupChat, ExpenseFormDialog, PaymentDialog, UPI & Finn UI
    │   ├── context/         # Auth, theme, and workspace state
    │   └── pages/           # Landing, Auth, Dashboard, Groups, GroupDetail, GroupStatement, SettleUp, Alerts, Profile, Finn
    └── test/                # Frontend unit tests
```

---

## Core Design Details

<details>
<summary><strong>How balances &amp; greedy debt simplification work</strong></summary>

<br />

- All calculations use **integer paise** to avoid floating-point rounding drift.
- Each expense credits its payer for the total and debits each selected participant for their share:
  - **Exact splits** must sum to the expense total.
  - **Equal splits** distribute leftover paise one at a time.
  - **Percentage splits** allocate whole paise first and assign any remainder to the largest fractional shares.
- Each **confirmed payment** reduces the sender's debt and the recipient's credit by the same amount. For example, if A pays `₹300` split equally with B and C, A is due `₹200` and B and C each owe `₹100`. Once B's `₹100` payment is confirmed, only C owes `₹100`.
- A **pending payment** reserves the amount in **Settle Up** while the recipient reviews it; the **Group Statement** lists pending and confirmed payments separately.
- The **greedy simplifier** sorts net creditors and debtors by amount and pairs them deterministically. Each match clears at least one participant's remaining balance, yielding at most `N − 1` transfers for `N` participants with nonzero balances without attempting an exhaustive NP-hard minimum-transfer search.

</details>

<details>
<summary><strong>UPI recording &amp; payment recovery lifecycle</strong></summary>

<br />

1. The payer opens **Settle Up**, verifies the recipient and amount, and launches a UPI app or scans the generated QR code.
2. Prepared transfers are saved on the server so they can be resumed after sign-in, and the payer records the completed transfer with its bank reference.
3. The recipient independently checks their bank or UPI app and either **confirms receipt** or marks the transfer as **unreceived**. Only confirmation updates the ledger.
4. Expired payment requests remain accessible for review, and transfer references help prevent a confirmed transfer from being credited twice, including across groups.

</details>

<details>
<summary><strong>Authentication, authorization &amp; real-time guarantees</strong></summary>

<br />

- Passwords are hashed with **bcrypt**; sessions use expiring **JWTs in HTTP-only cookies**. Sign-out revokes the current session, and credential changes revoke earlier sessions.
- Email verification and password recovery use expiring, single-use links. Google credentials are validated on the server, and linking an existing account requires proof of ownership.
- Every protected route checks group access and membership; browser writes enforce a trusted origin and request header.
- Socket.IO connections authenticate via short-lived tickets issued to verified sessions and broadcast to group rooms or private account rooms (optionally bridged via Redis). Chat history and alerts persist in MongoDB for catch-up on reconnect.
- Idempotency retry keys guard expense creation and chat against duplicate writes; critical group mutations use short-lived ownership leases and recoverable activity logs.

</details>

---

## Run Locally

### Prerequisites

- **Node.js `22.13+`** (Node 22 line) and **npm**
- Local **MongoDB** instance (and optional **Redis** instance)

### 1. Install dependencies & configure environment

```sh
npm ci --prefix backend
npm ci --prefix frontend
```

Copy [backend/.env.example](backend/.env.example) to `backend/.env` and [frontend/.env.example](frontend/.env.example) to `frontend/.env`, then generate a `JWT_SECRET`:

```sh
node -p "require('node:crypto').randomBytes(32).toString('hex')"
```

<details>
<summary><strong>Environment variables &amp; staging reference</strong></summary>

<br />

Keep real secrets in local ignored `.env` files or your deployment environment.

| Scope | Variables | Purpose |
| :--- | :--- | :--- |
| **Backend** | `MONGO_URI`, `JWT_SECRET`, `FRONTEND_URL` | Database, session signing, CORS, and account email link origin |
| **Backend** | `HOST`, `PORT` | Listen address/port (local frontend proxy expects port `5000` by default) |
| **Backend Tests** | `MONGO_URI_TEST` | Isolated test database ending in `_test` (suites create and drop fixture DBs) |
| **Both** | `GOOGLE_CLIENT_ID`, `VITE_GOOGLE_CLIENT_ID` | Matching Google web client ID allowing the frontend origin |
| **Backend Email** | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM` | SMTP settings for verification and password recovery |
| **Backend Email (Alt)** | `GMAIL_USER`, `GMAIL_APP_PASSWORD` | Gmail fallback when `SMTP_HOST` is omitted |
| **Backend Scaling** | `REDIS_URL`, `RATE_LIMIT_STORE` | Optional Redis for cross-instance socket events & rate limits (defaults to process-local) |
| **Frontend** | `VITE_API_URL` | Backend origin (production routes HTTP calls via frontend origin for first-party cookies) |
| **Staging** | `SETTL_STAGING_BACKEND_URL`, `STAGING_MONGO_URI`, `STAGING_JWT_SECRET`, `STAGING_FRONTEND_URL`, `STAGING_REDIS_URL` | Separate staging target, `_staging` database, secret, origin, and optional Redis |

- For staging, run `node server.js --staging` inside `backend` and pass `--mode staging` to Vite in `frontend`.
- Production validates an HTTPS `FRONTEND_URL` and requires a `JWT_SECRET` of at least 32 bytes.

</details>

### 2. Start the development servers

```sh
# Terminal 1 — Backend (http://localhost:5000)
npm --prefix backend run dev

# Terminal 2 — Frontend (http://localhost:5173)
npm --prefix frontend run dev
```

Open [localhost:5173](http://localhost:5173). To test multi-user group collaboration locally, configure email, verify two accounts in separate browser profiles, invite one from the other, and compare **Settle Up** with the **Group Statement**.

### 3. Quality checks

```sh
npm --prefix backend run check    # ESLint + API integration, business-rule & Finn tests
npm --prefix frontend run check   # ESLint + Vite production build
npm --prefix backend audit
npm --prefix frontend audit
```

> The shared Redis rate-limit test (`backend/test/rateLimitStore.test.mjs`) runs automatically when `REDIS_URL` is set and `RATE_LIMIT_STORE=redis`.

---

## Finn Financial Mentor

Open **Finn** from the floating button on any signed-in workspace page to explore budgeting, saving, emergency funds, debt payoff, and investing basics—before or after email verification. Finn is educational only: it has no live market data, bank access, or ability to mutate the shared ledger.

### Enable Gemini

Set `GEMINI_API_KEY` in `backend/.env` and restart the backend (`FINN_MODEL` is optional and defaults to `gemini-3.5-flash-lite`). Without a key, the Finn page reports chat as unavailable while the rest of Settl continues working normally.

<details>
<summary><strong>Finn architecture, knowledge library, privacy controls &amp; cost estimates</strong></summary>

<br />

- **Engine & Calculators:** Uses `@google/genai` with server-side authentication, rate limiting, SSE streaming, and validated tool calls for budgeting, savings, EMI, purchase affordability, avalanche vs. snowball debt payoff, spending reductions, usable salary increments, net worth, and nominal vs. inflation-adjusted investment projections.
- **Knowledge Library:** [library.js](backend/src/services/finn/knowledge/library.js) holds 12 curated modules (money fundamentals, budgets, savings, emergency funds, debt, banking, investments, wealth, insurance, Indian salary & taxes, scams, and career decisions) plus a dated registry of official sources ([RBI](https://rbi.org.in/financialeducation/Home.aspx), [SEBI](https://investor.sebi.gov.in/moneymatters.html), [Income Tax Department](https://www.incometax.gov.in/iec/foportal/help/individual/return-applicable-1), [NPCI](https://www.npci.org.in/what-we-do/upi/faqs)).
- **Financial Memory & Ledger Consent:** Memory starts off and updates only on explicit save. Connecting Settl records requires a verified email, separate consent, and opting in per reply via **Use my Settl records for this reply**. Tool outputs strip item descriptions, group names, emails, UPI IDs, and bank references.
- **Retention & Quotas:** Keeps up to 20 conversations and 30 replies per conversation (using up to 5 recent non-sensitive turns as context), capped at 20 reply attempts per 24 hours per account and 4 tool calls per reply. Review [Gemini data terms](https://ai.google.dev/gemini-api/terms) and use synthetic data for demos.
- **Testing & Cost Estimates:** Run `npm --prefix backend run test:finn` (covers retrieval across [15 financial scenarios](backend/test/fixtures/finnMentorScenarios.mjs), deterministic math, privacy stripping, and mocked Gemini pipelines). At listed standard paid rates for Gemini 3.5 Flash-Lite (`$0.30`/M input tokens, `$2.50`/M output tokens; [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite)), a 1,000-input / 350-output token reply costs roughly **`$1.18` per 1,000 replies**, and a tool-assisted reply (2,500 input / 550 output tokens) costs roughly **`$2.13` per 1,000 replies** (pre-tax, illustrative).

</details>

---

## Limitations & Roadmap

- **External UPI verification:** Recipients verify UPI transfers in their own bank/UPI app; Settl records user-entered references without bank API verification or fund custody.
- **Provider-dependent auth/email:** Production email delivery and Google sign-in require configured SMTP/Gmail and Google OAuth credentials (tests capture emails and mock Google tokens).
- **Dashboard batching:** The dashboard currently requests summaries per group; a batched summary endpoint is a natural optimization as group counts grow.
- **CI browser smoke tests:** Adding a small headless browser smoke test in CI would complement the existing API and build checks.

---

<div align="center">

Licensed under the [MIT License](LICENSE) · Built by [@mikumaraditya](https://github.com/mikumaraditya)

</div>
