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

The owner can add or remove minor admins from the **Minor administrators** section. Minor admins can review and approve applications but cannot add admins or delete worker accounts. The owner can permanently delete workers from **Worker accounts**; deleting a worker also deletes their profile photo and marketplace requests.

## Deploy to Netlify with Supabase

The Netlify deployment uses the functions in `netlify/functions` for the API and Supabase Postgres for persistent data. The existing local SQLite database is not copied, changed, or deployed; production starts with an empty database.

1. Create a Supabase project. In its **SQL Editor**, run the complete migration from `supabase/migrations/0001_gamskills.sql`.
2. Create the first production owner from a terminal in the project folder:

   ```powershell
   npm run admin:create:supabase
   ```

   The script asks for the project URL if `SUPABASE_URL` is not set, and prompts for the service-role key and password without echoing them. It creates only the owner account. Run the migration first.
3. Push this project to a Git provider, then in Netlify choose **Add new site → Import an existing project** and select the repository. Netlify reads `netlify.toml` and builds the static site into `dist`; only the frontend folders are published.
4. In Netlify site environment variables, set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` from Supabase project settings, then trigger a deploy. Keep the service-role key secret: never put it in frontend code, a committed file, or a `VITE_`/public variable.
5. Open the deployed URL and sign in with the production owner account.

All app data, including password hashes, sessions, worker profiles, photo data, requests, and customer-care messages, is stored in the Supabase project. Supabase tables have row-level security enabled and no public table grants; only the Netlify function uses the service-role key. Profile photo uploads are limited to 4 MB on this deployment to fit the serverless request-size limit.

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
- Server-side authorization restricts admin pages and review actions to provisioned administrators.
- Customer care contact details and messages are visible only to administrators and are stored for review.
- No sample accounts or listings are created.

## Deployment notes

Netlify serves the app over HTTPS and sets secure session cookies. Back up the Supabase database. Applicant verification is a manual admin workflow; this application does not independently verify identity, phone ownership, or credentials, and does not collect identity documents.
