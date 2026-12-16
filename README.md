# Deemona QA engine

Document-driven test automation. Each application has its own scenario document (the tester's guide). The engine reads that document, has an AI (Claude Haiku) write a Playwright test for every case **once**, lets you review and approve the code, and then replays the approved tests deterministically, with evidence and a report.

**Phase 1 is complete.** It runs from the command line. The dashboard comes in a later phase.

## How it works

```
guide (PDF / Word / Excel / Markdown)
  -> import      reads the cases (ID, steps, expected)
  -> compile     AI writes test code per case; checked for safety; optionally trial-run on the real app and repaired
  -> review      you read the code
  -> approve     only approved tests ever run
  -> run         approved tests replayed, dependency-aware, with evidence
  -> report      HTML + Markdown, failing screenshots embedded
```

If a case's wording changes in the document, its old compiled test and approval stop applying; it must be recompiled and re-approved. Unchanged cases are never recompiled, so AI cost is paid once.

## Setup

```bash
npm install
npx playwright install chromium
cp .env.example .env        # then edit .env
```

In `.env` set:

1. `QA_MASTER_KEY` (generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`). Keep a private copy. Without it stored test logins cannot be read.
2. `ANTHROPIC_API_KEY` (the `deemona-qa-engine` key) for compiling.
3. `RESEND_API_KEY` and `QA_INBOX_DOMAIN` for email tests (see below).

Create your workspace once:

```bash
npm run bootstrap -- "Deemona" you@example.com
```

## Daily use

Everything is `npm run qa -- <command>`. The first word after `--` is the command.

```bash
# 1. register the app and its test accounts
npm run qa -- app add "Finance OS" https://finance.deemona.com --env staging --success-url /dashboard
npm run qa -- cred set "Finance OS" A-owner          # asks for the email and a hidden password
npm run qa -- cred set "Finance OS" A-admin
# ... one per role in the guide (A-manager, A-accountant, A-staff, A-viewer, B-owner)

# 2. read the guide
npm run qa -- import "Finance OS" ./Deemona_AI_Finance_OS_Testers_Guide.pdf

# 3. compile a small slice first, with a live trial so the AI can fix its own locator mistakes
npm run qa -- compile "Finance OS" --section smoke,AUTH --trial
npm run qa -- review  "Finance OS"                    # read the code
npm run qa -- approve "Finance OS" --ids SMOKE-01,SMOKE-02,AUTH-01
npm run qa -- approve "Finance OS" --all-pending      # when you are happy with the rest

# 4. run and read the report
npm run qa -- run "Finance OS" --section smoke
npm run qa -- run "Finance OS"                        # everything approved
npm run qa -- status "Finance OS"
```

Reports are written to `qa-data/reports/`, evidence (screenshots, traces) to `qa-data/evidence/<run>/`.
`run` exits with code 1 if any case failed or was blocked, so it can gate a deployment.

**Important:** with the default local database only one process can open it at a time. Do not run `npm start` (the API) and the `qa` command together. Use a real Postgres (`DATABASE_URL`) if you want both.

## Results

| Result | Meaning |
|---|---|
| Pass | Every check held and the browser Console was clean. |
| Fail | A check failed, the app logged a Console error, or it returned a 5xx. Severity defaults: smoke S1, security and sign-in S2, everything else S3. |
| Blocked | A case it depends on failed, so it was not judged. |
| Needs review | The guide says "as designed / blocked or warned". The steps ran and what happened is recorded for a person to decide. Does not block other cases. |
| Not run | No compiled test, or not approved yet. |

## Test data (seeding)

Many cases need data (customers, invoices 10/35/65/95 days overdue, vendors...). A seed plan is a JSON file of API calls run before the tests; see `examples/seed.example.json`. Placeholders: `{{uniq}}`, `{{daysAgo:35}}`, `{{cred.A-owner.username}}`, captured values such as `{{customerId}}`. Run with `--seed plan.json`; captured values reach tests as `vars`. The example uses made-up Finance OS endpoints; it must be adapted to the real API.

## Email tests

Set `QA_INBOX_DOMAIN` to a **dedicated subdomain** such as `qa.deemona.com` that you add to Resend as a receiving domain (MX record on that subdomain only, never on your main domain), or to your free `<id>.resend.app` address. Tests get `inbox.address()` and `inbox.waitForEmail(...)` for sign-up verification, password reset and invites. Not testable this way: spam-folder placement, how an email looks on a phone, and WhatsApp delivery to a real handset.

## Writing documents the engine reads best

Any table with columns named ID, Steps and Expected (also "Test steps", "Expected result") works in Word, Excel (one sheet per section), Markdown and PDF. Put "Depends on: AR-01" in the steps to order cases. IDs look like `AR-01` or `INT-CRM-01`.

## Limits you should know about

- **Compiled tests are not sandboxed.** They are checked (no imports, `require`, `process`, `fetch`, `eval`...) and you approve each one, but approved code runs inside the QA process. Only run code you or someone you trust approved. A real per-tenant sandbox is a stage 2 requirement before selling this to others.
- The AI is good, not perfect. Always read compiled code before approving, especially the checks (`expect`) against the "Expected" column. A test that cannot fail is worse than no test.
- Cases about real devices, spam placement, visual judgement and similar are compiled to `needsReview` for a person.
- Tests that create data run against the real app. Use a staging site or dedicated QA companies and test accounts, never real customer data.

## Parts

| Part | Where |
|---|---|
| Multi-tenant database, vault, API | `src/db`, `src/crypto`, `src/registry`, `src/api` |
| Document readers | `src/docs` |
| AI compiler, safety check, trial runner | `src/compiler` |
| Orchestrator (plain code) | `src/orchestrator` |
| Playwright runner | `src/runner` |
| Resend inbox | `src/inbox` |
| Seeding | `src/seed` |
| Reports | `src/report` |
| Command line | `src/cli`, `scripts/qa.ts` |

Run `npm test` (needs a browser; about 80 seconds) and `npm run typecheck`.

## Recording a test case by hand

For flows the AI cannot work out from the page alone (forms, multi-step screens), do the case once yourself and let the engine build the test from it:

```
npm run qa -- record <app> <case-id> [--as A-owner]
npm run qa -- compile <app> --ids <case-id> --force --trial
npm run qa -- review <app> --ids <case-id>
```

`record` opens a browser already signed in as the chosen test account, with Playwright's recorder panel beside it. Do the steps by hand, then close the browser window. Type one sentence saying what must be true at the end. The sign-in is not recorded and typed passwords are replaced with `***`. Record on a dedicated QA company only. Recording again replaces the earlier recording for that case.

## The dashboard

```
npm run qa -- dashboard
```

Opens a screen in your browser (http://127.0.0.1:4200) with every application, its cases, and the state of each test. You can read a test's code, approve or reject it, start a run of the approved tests and open the report. It listens on this computer only unless you change `QA_HOST`. Leave the command window open while you use it, and close it (Ctrl+C) before using other `qa` commands, because the database can be used by one program at a time.

Compiling and recording still happen on the command line; the dashboard is for reviewing, approving and running.

### Signing in

The dashboard is a normal account-based app: sign in, create an account (if registration is on), forgot password with an emailed reset link, change password, sign out, and a Team page for inviting people.

- **First time (the owner made by `npm run bootstrap`):** that person has no password yet. Run `npm run qa -- user set-password you@example.com` (the password is typed hidden), or open the dashboard and use "Forgot password?". `npm run qa -- user list` shows who can sign in.
- **Roles:** owner and admin manage the team; owner, admin and QA lead can approve and reject tests; testers can run approved tests; viewers can only read.
- **Email:** set `RESEND_API_KEY` and `QA_MAIL_FROM` (a sender on a domain verified in Resend). Without them nothing is emailed: reset and confirmation links are printed in the window where the dashboard runs, which is enough on your own computer.
- **Registration** is off by default (invite-only). Set `QA_ALLOW_REGISTRATION=true` to let people create their own workspace.
- Passwords are stored only as salted scrypt hashes. Emailed links work once and expire (reset 60 minutes, confirm 48 hours, invitation 7 days). Changing or resetting a password ends the other sign-ins. Repeated wrong attempts are slowed down.

### Hosting it (GitHub, then Render)

`npm start` runs the same dashboard from environment settings, so what you test here is what runs there.

1. Put the project on GitHub. `.env`, `qa-data/` and `pgdata/` must never be committed (they are in `.gitignore`; check before the first push).
2. On Render create a Postgres database and a Node web service from the repository. Build command `npm ci`; start command `npm start`.
3. Environment settings on Render: `DATABASE_URL` (the database's internal URL), `QA_MASTER_KEY` (the same value you use here, or every saved test login becomes unreadable), `QA_PUBLIC_URL` (your https address), `QA_HOST=0.0.0.0`, `QA_TRUST_PROXY=1`, `RESEND_API_KEY`, `QA_MAIL_FROM`, `ANTHROPIC_API_KEY`, and `QA_DATA_DIR` pointing at a persistent disk if you want reports and evidence kept.
4. Create the first owner: either set `QA_ALLOW_REGISTRATION=true` for a moment and register, or run `npm run bootstrap` from the Render shell and then use "Forgot password?".

**Know this before relying on the hosted copy for runs:** the browser tests need a real Chrome with a window. A small Render server has none, and Finance OS refuses to sign in headless. Reviewing, approving and reading reports work fine when hosted; running tests is best done from your own computer against the same database until a separate runner is added.

## Scheduled runs and failure alerts

Open an application, then the **Schedule** tab.

- **Schedules** run the application's approved tests by themselves: every day, Monday to Friday, on chosen days, or every few hours, in your time zone. They start only while the dashboard window (`npm run qa -- dashboard`) is open on a computer that is awake. If it was closed at the time, that run is skipped and marked Missed (a run up to 2 hours late still goes ahead). A scheduled run waits in the same line as the Run button.
- **Integrations** (owners and admins): Jira, GitHub, GitLab, Azure DevOps, Jenkins, TestRail, Twilio and signed webhooks. Tokens are kept in the encrypted vault, never shown again, and removed from every log line. Defects become issues (with the screenshot), passing cases comment on and move their issue, issue status is read back every 30 minutes, and TestRail gets run results. Jira can also connect through Atlassian OAuth if `QA_JIRA_CLIENT_ID` and `QA_JIRA_CLIENT_SECRET` are set. CI tools start runs with an access token (`POST /api/ci/runs`, then poll the `statusUrl`); a token runs production only if an owner or admin allows it.
- **Alerts** tell you when a run finds failures, when a run could not finish, and (optional) when a failing application passes again. They go by email and/or to a webhook (Slack, Teams or Discord incoming webhook). Email needs `RESEND_API_KEY` and `QA_MAIL_FROM` in `.env`; without them the email is only printed in the dashboard window, but a webhook works without it. Only owners and admins can change alerts, and "Send a test alert" checks they arrive.

## Running several browsers at once

The Run button on an application page has a "Browsers at once" choice (1 to `QA_MAX_PARALLEL`, default 4). With more than one:

- Cases that only look at pages share the browsers.
- Cases that create, edit or delete data (a save or create button, or a non-read API request) run one at a time, after the rest, so two cases never change the same records together.
- The first case that needs a test account signs in; the others wait a moment and reuse that session instead of signing in again.

The command line has the same option: `npm run qa -- run <app> --concurrency 3`.

If a run is already going, a new run waits in line (shown on the Overview page, with a Remove button) and starts when the first one ends.

## Compile, map and record from the dashboard

The command line still works, but the Setup tab now does it too (owners, admins and QA leads):

- **Map the pages**: opens a browser window on this computer, signs in with a saved test login and notes the pages, buttons and fields so the AI writes better tests. It only reads.
- **Write tests with AI**: pick the cases (Setup tab, the selection bar on the Cases tab, or one case's drawer). You first see how many cases need a test and a rough cost for the model in `.env`. Nothing is sent until you press the button. Progress shows in the banner, and Cancel keeps what is already written. Tests land as "Pending review"; you still read and approve each one.
- **Record by hand**: opens a window already signed in. Do the steps, close it, read the steps (typed passwords are replaced with `***`), say what must be true at the end and save. The recording is used when the AI writes that case's test. Record on the QA test company only. A recording that you do not save is forgotten after an hour and never written to disk.

These jobs share the one-at-a-time line with test runs, so a compile never opens a browser while a run is using it. The AI key must be in `.env` (`ANTHROPIC_API_KEY`); never type it into the page. A copy hosted on a server has no screen, so mapping, recording and trial runs are switched off there; writing tests without a trial still works.

## When pages change: repair suggestions and locator fallbacks

- **Locator fallbacks.** While a test runs, a click/fill/select that cannot find its element waits up to 10 s, then tries close alternatives (case/plural differences, button vs link, label vs placeholder). It only accepts a match when exactly one visible element fits. Checks (`expect`) are never healed. A test that passes this way is reported as "Passed, but the page no longer matches the test". Turn off with `QA_HEAL=0` in `.env`.
- **Suggest a fix.** On a case whose last run failed (or healed), press *Suggest a fix*. The AI reads the failure, proposes new code and tries it in a browser. You see the old and new lines side by side and press Apply or Dismiss; nothing changes until you apply. It refuses when the app itself is at fault (server error, wrong value) and rejects fixes that weaken the checks.

## API and visual tests

- **Kind of test** is chosen when writing tests with AI: *browser*, *API* or *visual*.
- **API tests** call the backend directly with `apiLogin('<label>')` (signs in once, finds the token in the page storage; header name can be overridden). They must check the status and the response body. The site map lists API calls seen while browsing.
- **Visual tests** call `visual('<name>')`. The first run is a capture that needs your approval as the baseline. Later runs compare against it; by default up to 0.1% changed pixels is allowed. A difference shows Approved / Latest / Differences images with Accept or Reject. Baselines depend on the machine and browser, so approve them on the machine that runs the tests.

## Backend only: the dashboard lives in its own repository

This repository is the backend (API, runner, AI, database). The dashboard page is the separate **deemona-qa-frontend** repository, which serves the page and forwards `/api/*`, `/auth/*` and `/report/*` here.

- Set `QA_PUBLIC_URL` to the **frontend's** address (locally `http://localhost:4200`). The backend only accepts sign-in and changes from that address.
- If the backend is reached under its own host name too, add that host to `QA_ALLOWED_HOSTS`.
- Opening the backend address directly shows a short "backend is running" note, not the dashboard.
- Deploy both together: a new backend feature usually needs the matching page.

## Hosting on Render

`Dockerfile` and `render.yaml` are included. The container carries Chrome, so the service needs a plan with about 2 GB of memory and a persistent disk (the blueprint asks for both). Create a Blueprint from this repository, type the secret values into Render yourself, then deploy `deemona-qa-frontend` and point its `QA_BACKEND_URL` at this service. Set `QA_PUBLIC_URL` here to the frontend's address. Runs on a server are headless; recording by hand is done on your own computer.

## Moving your local data to Neon (or any Postgres)

Your local database is in `./pgdata`. To copy it to an **empty** Postgres database:

```powershell
$env:TARGET_DATABASE_URL = "<the connection string from Neon>"
npm run copy-db
```

It creates the tables, copies every row (cases, approved tests, runs, evidence, saved logins, people) and checks the row counts. The local data is not changed, and a failed copy leaves the target empty. Stored test logins are encrypted with `QA_MASTER_KEY`, so the server must use the **same** key as this computer. Then set `DATABASE_URL` to the same connection string on Render.

## Scheduled testing

Schedules run daily, hourly, weekly, monthly or every N days, or are started by CI (`POST /api/ci/schedules/:id/trigger`, with an `Idempotency-Key`), by a release (`POST /api/ci/releases`) or by hand. Every start first claims a row in `schedule_runs` (unique per schedule and slot), so a repeated trigger, a second server or a restart never starts a run twice. A run lost in a restart is marked interrupted and is not started again. Production needs an owner or admin to allow it on the schedule, by typing the application name; CI tokens also need "allow production".

## Notifications and alerts

Every run, failure, defect, approval, schedule and environment event is recorded in a per-workspace feed, and sent to channels by **alert rules** (test run failed, high failure rate, run delay, new defect, environment unavailable, scheduled run missed). Each rule has a severity, thresholds, channels (email, Slack, Teams, webhook, SMS) and an optional application scope.

- **Severity routing:** critical and high go out at once, medium is grouped (default 15 minutes), low goes in the daily digest. Editable under Digest & Reports.
- **De-duplication:** repeats of the same alert inside the window (default 30 minutes) fold into one notification with a ×N count.
- **Delivery history:** every send is recorded; failed sends retry up to three times, and can be retried by hand.
- **Environment checks** run only when an "environment unavailable" rule is on. A hosted copy skips private addresses.
- Read state, preferences and the unread count are per person, and people only see applications they can access.
- A weekly QA summary is sent once per week at the configured time.

## Subscription and usage

The **Subscription & Usage** page shows the plan, usage against limits, add-ons, licences and invoices.

- **Plans and prices are proposed, not final.** They are constants in `src/billing/plans.ts` (Starter, Professional, Business, Enterprise by contract) and are meant to be edited. Charging is by execution capacity, AI generations, parallel runners and add-ons, not only per user.
- **New workspaces start a 30-day Professional trial.** Nothing is charged. When it ends the status becomes Expired until an owner or admin picks a plan.
- **Limits are soft.** They are measured and alerted on (80 / 90 / 100 % by default, once per period) but never block a run.
- **Upgrades apply immediately; downgrades apply at the period end,** and are refused while apps or users exceed the lower plan's limits.
- **No payment gateway is connected.** Invoices (18 % GST, annual = 10 months) are generated at each period end and downloaded as HTML. Owners and admins record an offline payment reference (NEFT/UPI/cheque). Card or bank account numbers are never stored; online card payments would need a gateway such as Razorpay.
- Billing records are visible to owners and admins only; everyone can see usage. Every change is written to the audit trail.
