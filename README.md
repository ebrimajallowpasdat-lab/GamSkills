# GamSkills

GamSkills is a worker marketplace built with HTML/CSS/JavaScript, Node.js, and SQLite. Accounts and worker applications are stored persistently; worker profiles remain private from search until an administrator reviews and approves them.

## Requirements

- Node.js 22.13 or newer (`node:sqlite` is built into Node).

## Run locally

From the project folder, install dependencies:

```powershell
npm install
```

On a new install, create the owner account once as described below, then start the app:

```powershell
npm start
```

Open <http://localhost:3000>. The server creates `data/gamskills.sqlite` on first run. To stop the server, press Ctrl+C.
Set `PORT` to change the listening port or `DATABASE_PATH` to store SQLite elsewhere. `DATABASE_PATH=:memory:` is useful for a temporary session.

## First-time owner setup

From the project folder, run:

```powershell
npm run admin:create
```

Enter your admin phone number and a password of at least 12 characters when prompted; the password is hidden. Then run `npm start`, open <http://localhost:3000/Pages/login_form.html>, and sign in with those details. The home page shows **Review applications** after you sign in as the owner. There is no public administrator signup. If an owner already exists, the setup command refuses to create another one.

When reviewing an applicant, contact them and verify their phone number and skill. Approval requires both verification checkboxes and a private review note; rejected applicants can update their details and resubmit. Approval makes the worker listing searchable. Identity documents are not collected or stored by this application.

## Admin roles

The owner can add or remove minor admins from the **Minor administrators** section. Minor admins can review and approve applications but cannot add admins or delete worker accounts. The owner can permanently delete workers from **Worker accounts**; deleting a worker also deletes their profile photo and marketplace requests. Owners can create a shareable portfolio demo link from the admin page, then replace or revoke it; anyone with the active link can open the sample-only marketplace demo.

## Deploy to Netlify with Supabase

The Netlify deployment uses the functions in `netlify/functions` for the API and Supabase Postgres for persistent data. The existing local SQLite database is not copied, changed, or deployed; production starts with an empty database.

1. Create a Supabase project. In its **SQL Editor**, run the migrations in order: `supabase/migrations/0001_gamskills.sql`, `supabase/migrations/0002_marketplace_features.sql`, `supabase/migrations/0003_direct_worker_payments.sql`, `supabase/migrations/0004_portfolio_demo_links.sql`, `supabase/migrations/0005_remove_platform_fees.sql`, then `supabase/migrations/0006_in_app_notifications.sql`.
2. Create the first production owner from a terminal in the project folder:

   ```powershell
   npm run admin:create:supabase
   ```

   The script asks for the project URL if `SUPABASE_URL` is not set, and prompts for the service-role key and password without echoing them. It creates only the owner account. Run the migration first.
3. Push this project to a Git provider, then in Netlify choose **Add new site → Import an existing project** and select the repository. Netlify reads `netlify.toml` and builds the static site into `dist`; only the frontend folders are published.
4. In Netlify site environment variables, set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` from Supabase project settings, then trigger a deploy. Keep the service-role key secret: never put it in frontend code, a committed file, or a `VITE_`/public variable.
5. Open the deployed URL and sign in with the production owner account.

All app data, including password hashes, sessions, worker profiles, photo data, requests, customer-care messages, and notifications, is stored in the Supabase project. Supabase tables have row-level security enabled and no public table grants; only the Netlify function uses the service-role key. Profile photo uploads are limited to 4 MB on this deployment to fit the serverless request-size limit.

### Direct job payments

GamSkills does not provide a stored-value wallet or collect the job price. After agreeing to a job, the client pays the worker directly through mobile money. The worker's number is shown only to the client on that active request. After the work is submitted, the client records the transfer reference and the worker confirms receipt. These are participant confirmations, not independent proof from the mobile-money provider.

GamSkills does not charge a service fee or commission. Disputes can pause job approval, but cannot freeze or reverse a direct worker payment. GamSkills administrators can review evidence and mark a confirmed direct-payment job complete or close the dispute. Any return of money already paid to a worker must be arranged directly between the client and worker. Mobile-money provider charges, if any, are outside GamSkills. Do not promise escrow, guaranteed refunds, or provider-verified worker payments.

### Password recovery

Passwords are salted hashes and cannot be viewed or recovered. If an account holder forgets their password, verify their identity through a trusted contact channel and, as the owner, create a one-time recovery code in **Account recovery** using their registered phone number. Share the code privately with that verified person. It expires after 15 minutes, allows five attempts, and can be used once to set a new password of at least 12 characters. A reset signs the account out of all sessions. Do not issue or share a code until the person is verified.

Run the API and authorization tests with:

```powershell
npm test
```

## Features

- Client and worker registration, login, and logout.
- Passwords hashed with scrypt; sessions are stored server-side and use HttpOnly cookies.
- Public worker search by skill and location.
- Public customer-care form for support messages, missing skill/location suggestions, and feedback; administrators can review submissions in the dashboard.
- Worker applications stay out of search until manually approved by an administrator.
- Private administrator queue for verifying phone numbers and skills, approving or rejecting applicants, and recording internal review notes.
- Clients and workers can upload and replace a profile photo from their **Account/Profile** page. JPEG, PNG, and WebP photos are re-encoded to JPEG, resized, and stripped of metadata.
- Approved worker photos are public with their listings. Client photos are private to the client, administrators, and workers who received a request from that client.
- Worker profile editing, restricted to the signed-in worker; profile edits after rejection return the application to review.
- Client-to-worker service requests and worker inbox/status updates.
- In-app notifications for new requests, messages, application decisions, and job/payment updates, with unread counts on the Inbox and Admin icons. Optional browser alerts work while the site is open; this does not send SMS or notify users after they close the site.
- Private client/worker conversations with text and short voice notes; administrators can review messages for dispute support, and that review access is disclosed in the inbox.
- Worker portfolios with up to two work photos, captions, client comments, and public ratings/feedback after a request is closed. Public profiles omit phone numbers.
- Owner-created tracked referral links with promoter attribution, visit counts, and attributed sign-ups.
- Non-custodial job payments: clients pay workers directly through mobile money; the app records the client's transaction reference and the worker's confirmation. GamSkills never receives or holds the job price.
- No GamSkills service fees or commissions. Clients pay workers their full agreed price directly through mobile money; provider charges, if any, are separate.
- Disputes pause completion, not the worker's direct payment. Administrators can mark a directly paid job complete or close the dispute. Any return of a direct worker payment must be arranged by the client and worker.
- Server-side authorization restricts admin pages and review actions to provisioned administrators.
- Customer care contact details and messages are visible only to administrators and are stored for review.
- No sample accounts or listings are created.

## Installable beta app

The separate `beta-app` folder contains the GamSkills installable web app (PWA). It works on Android and iPhone without an app-store listing: deploy the website over HTTPS, open `/beta-app/`, then use **Install the beta app** on supported Android browsers. On iPhone, open the page in Safari and choose **Share → Add to Home Screen**. The beta uses the existing secure website API and needs an internet connection for account and marketplace features; only its app shell is cached for offline launch. It is not a signed Android APK or a native iOS app.

## Suggested startup launch

1. Start in one town and a few services. Verify worker phone numbers and skills, photograph completed jobs with permission, and personally help the first clients and workers.
2. Run short interviews after each job. Track completed jobs, repeat clients, worker response time, cancellations, disputes, refunds, and acquisition cost—not just sign-ups.
3. Explain the payment flow before a job starts: clients pay workers directly, and GamSkills does not charge a platform fee. Publish a clear cancellation, evidence, dispute, and direct-refund process. The app records both parties' payment confirmations but cannot independently verify a mobile-money transfer.
4. Ask a qualified Gambian adviser which rules apply to your marketplace and its direct-payment model. Do not describe this feature as escrow, a wallet, a refund guarantee, or an automatic worker payout.
5. Keep API credentials only in deployment secrets, never in the PWA. In-app alerts update while the website is open; optional browser alerts need HTTPS and the user's permission, and cannot notify someone after the site is closed.
6. Begin with a small, manually supported pilot. Make safety, reliable service, transparent pricing, and fast dispute resolution the reason people recommend the marketplace.

## Deployment notes

Netlify serves the app over HTTPS and sets secure session cookies. Back up the Supabase database. Applicant verification is a manual admin workflow; this application does not independently verify identity, phone ownership, or credentials, and does not collect identity documents.
