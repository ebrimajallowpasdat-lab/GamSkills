"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { promisify } = require("node:util");
const { DatabaseSync } = require("node:sqlite");
const { InvalidImageError, normalizeImage } = require("./api/media");

const scrypt = promisify(crypto.scrypt);
const ROOT = __dirname;
const SESSION_COOKIE = "gamskills_session";
const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_PROFILE_IMAGE_BYTES = 4 * 1024 * 1024;
const MIME_TYPES = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mp4": "video/mp4",
    ".png": "image/png",
    ".webmanifest": "application/manifest+json",
    ".webp": "image/webp"
};

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function sendJson(response, status, value, extraHeaders = {}) {
    const body = JSON.stringify(value);
    response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        ...extraHeaders
    });
    response.end(body);
}

function readJson(request, maxBytes = MAX_BODY_BYTES) {
    const contentType = request.headers["content-type"] || "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
        return Promise.reject(new HttpError(415, "Send request data as JSON."));
    }

    return new Promise((resolve, reject) => {
        const chunks = [];
        let bytes = 0;
        request.on("data", chunk => {
            bytes += chunk.length;
            if (bytes > maxBytes) {
                reject(new HttpError(413, "The request is too large."));
                request.resume();
                return;
            }
            chunks.push(chunk);
        });
        request.on("end", () => {
            if (bytes > maxBytes) return;
            try {
                const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                if (!value || typeof value !== "object" || Array.isArray(value)) {
                    throw new HttpError(400, "The request body must be a JSON object.");
                }
                resolve(value);
            } catch (error) {
                reject(error instanceof HttpError ? error : new HttpError(400, "The request body contains invalid JSON."));
            }
        });
        request.on("error", reject);
    });
}

function stringValue(value) {
    return typeof value === "string" ? value.trim() : "";
}

function validateText(value, label, min, max) {
    const text = stringValue(value);
    if (text.length < min || text.length > max) {
        throw new HttpError(400, `${label} must be between ${min} and ${max} characters.`);
    }
    return text;
}

function validatePhone(value) {
    const phone = stringValue(value).replace(/[\s()-]/g, "");
    if (!/^\+?\d{7,15}$/.test(phone)) {
        throw new HttpError(400, "Enter a valid phone number (7 to 15 digits).");
    }
    return phone;
}

function safeUser(user) {
    return {
        id: user.id,
        name: user.name,
        phone: user.phone,
        role: user.role,
        adminLevel: user.role === "admin" ? user.admin_level : null,
        avatarUrl: user.avatar_data ? `/api/users/${user.id}/avatar` : null,
        workerProfile: user.role === "worker" ? {
            skill: user.skill,
            location: user.location,
            description: user.description,
            price: user.price,
            applicationStatus: user.application_status,
            reviewNote: user.review_note
        } : null
    };
}

function readCookie(request, name) {
    const cookieHeader = request.headers.cookie || "";
    for (const part of cookieHeader.split(";")) {
        const separator = part.indexOf("=");
        if (separator < 0) continue;
        if (part.slice(0, separator).trim() === name) {
            return part.slice(separator + 1).trim();
        }
    }
    return "";
}

function createAppServer(options = {}) {
    const databasePath = options.databasePath || process.env.DATABASE_PATH || path.join(ROOT, "data", "gamskills.sqlite");
    if (databasePath !== ":memory:") {
        fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    const database = new DatabaseSync(databasePath);
    database.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            phone TEXT NOT NULL UNIQUE,
            password_salt TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('client', 'worker')),
            created_at INTEGER NOT NULL,
            avatar_data BLOB,
            avatar_mime TEXT
        );
        CREATE TABLE IF NOT EXISTS worker_profiles (
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            skill TEXT NOT NULL,
            location TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            price TEXT NOT NULL DEFAULT '',
            application_status TEXT NOT NULL DEFAULT 'approved'
                CHECK (application_status IN ('pending', 'approved', 'rejected')),
            review_note TEXT NOT NULL DEFAULT '',
            reviewed_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS admins (
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            admin_level TEXT NOT NULL DEFAULT 'owner'
                CHECK (admin_level IN ('owner', 'moderator'))
        );
        CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS notifications (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            destination TEXT NOT NULL CHECK (destination IN ('inbox', 'profile', 'admin')),
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            href TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            read_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS notifications_user_unread_idx
            ON notifications(user_id, destination, created_at DESC)
            WHERE read_at IS NULL;
        CREATE INDEX IF NOT EXISTS notifications_user_created_idx
            ON notifications(user_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS contact_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            client_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            worker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            message TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'new'
                CHECK (status IN ('new', 'accepted', 'closed')),
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS request_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            request_id INTEGER NOT NULL REFERENCES contact_requests(id) ON DELETE CASCADE,
            sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            message TEXT NOT NULL DEFAULT '',
            audio_data TEXT,
            audio_mime TEXT,
            created_at INTEGER NOT NULL,
            CHECK (message != '' OR audio_data IS NOT NULL)
        );
        CREATE TABLE IF NOT EXISTS worker_portfolio (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            worker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            slot INTEGER NOT NULL CHECK (slot IN (1, 2)),
            image_data BLOB NOT NULL,
            image_mime TEXT NOT NULL,
            caption TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            UNIQUE (worker_id, slot)
        );
        CREATE TABLE IF NOT EXISTS portfolio_comments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            portfolio_id INTEGER NOT NULL REFERENCES worker_portfolio(id) ON DELETE CASCADE,
            author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            comment TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS worker_reviews (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            request_id INTEGER NOT NULL UNIQUE REFERENCES contact_requests(id) ON DELETE CASCADE,
            reviewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            worker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
            feedback TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS work_agreements (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            request_id INTEGER NOT NULL UNIQUE REFERENCES contact_requests(id) ON DELETE CASCADE,
            client_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            worker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            amount_gmd INTEGER NOT NULL CHECK (amount_gmd > 0),
            scope TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'proposed'
                CHECK (status IN ('proposed', 'agreed', 'funding', 'funded', 'in_progress',
                    'submitted', 'disputed', 'released', 'refunded')),
            dispute_reason TEXT NOT NULL DEFAULT '',
            payment_reference TEXT NOT NULL DEFAULT '',
            wave_checkout_id TEXT,
            wave_launch_url TEXT,
            client_payment_reference TEXT NOT NULL DEFAULT '',
            worker_payment_confirmed_at INTEGER,
            fee_status TEXT NOT NULL DEFAULT 'not_due',
            fee_wave_checkout_id TEXT,
            fee_wave_launch_url TEXT,
            fee_paid_at INTEGER,
            commission_gmd INTEGER NOT NULL DEFAULT 0,
            worker_credit_gmd INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS work_evidence (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            agreement_id INTEGER NOT NULL REFERENCES work_agreements(id) ON DELETE CASCADE,
            worker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('before', 'after')),
            image_data TEXT NOT NULL,
            image_mime TEXT NOT NULL,
            caption TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            UNIQUE (agreement_id, kind)
        );
        CREATE TABLE IF NOT EXISTS referral_codes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            code TEXT NOT NULL UNIQUE,
            promoter_name TEXT NOT NULL,
            promoter_phone TEXT NOT NULL,
            created_by INTEGER NOT NULL REFERENCES admins(user_id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS portfolio_demo_links (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            token_hash TEXT NOT NULL UNIQUE,
            created_by INTEGER NOT NULL REFERENCES admins(user_id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            revoked_at INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS portfolio_demo_single_active_idx
            ON portfolio_demo_links ((revoked_at IS NULL))
            WHERE revoked_at IS NULL;
        CREATE TABLE IF NOT EXISTS referral_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            referral_id INTEGER NOT NULL REFERENCES referral_codes(id) ON DELETE CASCADE,
            event_type TEXT NOT NULL CHECK (event_type IN ('visit', 'signup')),
            user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS customer_care_submissions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            phone TEXT NOT NULL,
            category TEXT NOT NULL
                CHECK (category IN ('support', 'missing_service', 'feedback')),
            skill TEXT,
            location TEXT,
            message TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'new'
                CHECK (status IN ('new', 'reviewed')),
            created_at INTEGER NOT NULL,
            reviewed_at INTEGER,
            reviewed_by INTEGER REFERENCES admins(user_id) ON DELETE SET NULL
        );
        CREATE TABLE IF NOT EXISTS password_resets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            code_salt TEXT NOT NULL,
            code_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            created_by INTEGER NOT NULL REFERENCES admins(user_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
        CREATE INDEX IF NOT EXISTS requests_client_idx ON contact_requests(client_id, created_at);
        CREATE INDEX IF NOT EXISTS requests_worker_idx ON contact_requests(worker_id, created_at);
        CREATE INDEX IF NOT EXISTS messages_request_idx ON request_messages(request_id, created_at);
        CREATE INDEX IF NOT EXISTS portfolio_worker_idx ON worker_portfolio(worker_id, created_at);
        CREATE INDEX IF NOT EXISTS portfolio_comments_idx ON portfolio_comments(portfolio_id, created_at);
        CREATE INDEX IF NOT EXISTS reviews_worker_idx ON worker_reviews(worker_id, created_at);
        CREATE INDEX IF NOT EXISTS agreements_worker_idx ON work_agreements(worker_id, status);
        CREATE INDEX IF NOT EXISTS referral_events_idx ON referral_events(referral_id, event_type);
        CREATE INDEX IF NOT EXISTS customer_care_status_idx
            ON customer_care_submissions(status, created_at);
        CREATE INDEX IF NOT EXISTS password_resets_expiry_idx ON password_resets(expires_at);
    `);
    const userColumns = new Set(database.prepare("PRAGMA table_info(users)").all().map(column => column.name));
    if (!userColumns.has("avatar_data")) database.exec("ALTER TABLE users ADD COLUMN avatar_data BLOB");
    if (!userColumns.has("avatar_mime")) database.exec("ALTER TABLE users ADD COLUMN avatar_mime TEXT");
    const profileColumns = new Set(database.prepare("PRAGMA table_info(worker_profiles)").all().map(column => column.name));
    if (!profileColumns.has("application_status")) {
        database.exec(`
            ALTER TABLE worker_profiles
            ADD COLUMN application_status TEXT NOT NULL DEFAULT 'approved'
                CHECK (application_status IN ('pending', 'approved', 'rejected'))
        `);
    }
    if (!profileColumns.has("review_note")) {
        database.exec("ALTER TABLE worker_profiles ADD COLUMN review_note TEXT NOT NULL DEFAULT ''");
    }
    if (!profileColumns.has("reviewed_at")) {
        database.exec("ALTER TABLE worker_profiles ADD COLUMN reviewed_at INTEGER");
    }
    const adminColumns = new Set(database.prepare("PRAGMA table_info(admins)").all().map(column => column.name));
    if (!adminColumns.has("admin_level")) {
        database.exec(`
            ALTER TABLE admins
            ADD COLUMN admin_level TEXT NOT NULL DEFAULT 'owner'
                CHECK (admin_level IN ('owner', 'moderator'))
        `);
    }
    const agreementColumns = new Set(database.prepare("PRAGMA table_info(work_agreements)").all()
        .map(column => column.name));
    if (!agreementColumns.has("client_payment_reference")) {
        database.exec("ALTER TABLE work_agreements ADD COLUMN client_payment_reference TEXT NOT NULL DEFAULT ''");
    }
    if (!agreementColumns.has("worker_payment_confirmed_at")) {
        database.exec("ALTER TABLE work_agreements ADD COLUMN worker_payment_confirmed_at INTEGER");
    }
    if (!agreementColumns.has("fee_status")) {
        database.exec("ALTER TABLE work_agreements ADD COLUMN fee_status TEXT NOT NULL DEFAULT 'not_due'");
    }
    if (!agreementColumns.has("fee_wave_checkout_id")) {
        database.exec("ALTER TABLE work_agreements ADD COLUMN fee_wave_checkout_id TEXT");
    }
    if (!agreementColumns.has("fee_wave_launch_url")) {
        database.exec("ALTER TABLE work_agreements ADD COLUMN fee_wave_launch_url TEXT");
    }
    if (!agreementColumns.has("fee_paid_at")) {
        database.exec("ALTER TABLE work_agreements ADD COLUMN fee_paid_at INTEGER");
    }
    database.exec(`
        UPDATE work_agreements
        SET commission_gmd = CASE WHEN fee_status = 'paid' THEN commission_gmd ELSE 0 END,
            fee_status = CASE WHEN fee_status = 'due' THEN 'waived' ELSE fee_status END,
            fee_wave_checkout_id = NULL,
            fee_wave_launch_url = NULL
        WHERE fee_status = 'due'
            OR fee_wave_checkout_id IS NOT NULL
            OR fee_wave_launch_url IS NOT NULL
    `);
    database.exec(`
        CREATE TRIGGER IF NOT EXISTS notify_new_work_request
        AFTER INSERT ON contact_requests
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.worker_id, 'inbox', 'New work request',
                'A client sent you a work request.', '/Pages/inbox.html', NEW.created_at);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_new_worker_application
        AFTER INSERT ON worker_profiles
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            SELECT user_id, 'admin', 'New worker application',
                'A worker profile is waiting for review.', '/Pages/admin.html',
                COALESCE(NEW.reviewed_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
            FROM admins;
        END;

        CREATE TRIGGER IF NOT EXISTS notify_worker_application_status
        AFTER UPDATE OF application_status ON worker_profiles
        WHEN OLD.application_status IS NOT NEW.application_status
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.user_id, 'profile', 'Application update',
                CASE NEW.application_status
                    WHEN 'approved' THEN 'Your worker application was approved.'
                    WHEN 'rejected' THEN 'Your worker application needs changes.'
                    ELSE 'Your worker application is waiting for review.'
                END, '/Pages/profile.html',
                COALESCE(NEW.reviewed_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000));
        END;

        CREATE TRIGGER IF NOT EXISTS notify_client_request_status
        AFTER UPDATE OF status ON contact_requests
        WHEN OLD.status IS NOT NEW.status
            AND (NEW.status = 'accepted' OR (NEW.status = 'closed' AND NOT EXISTS (
                SELECT 1 FROM work_agreements a
                WHERE a.request_id = NEW.id AND a.status IN ('released', 'refunded')
            )))
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.client_id, 'inbox', 'Request update',
                CASE NEW.status WHEN 'accepted' THEN 'A worker accepted your request.'
                    ELSE 'Your request was closed.' END,
                '/Pages/inbox.html', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_new_conversation_message
        AFTER INSERT ON request_messages
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            SELECT CASE WHEN NEW.sender_id = r.client_id THEN r.worker_id ELSE r.client_id END,
                'inbox', 'New message', 'You received a new message about a work request.',
                '/Pages/inbox.html', NEW.created_at
            FROM contact_requests r
            WHERE r.id = NEW.request_id
                AND NEW.sender_id IN (r.client_id, r.worker_id);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_client_new_job_offer
        AFTER INSERT ON work_agreements
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.client_id, 'inbox', 'Job price sent',
                'A worker sent you a job price to review.', '/Pages/inbox.html', NEW.created_at);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_client_updated_job_offer
        AFTER UPDATE OF amount_gmd, scope ON work_agreements
        WHEN NEW.status = 'proposed'
            AND (OLD.amount_gmd IS NOT NEW.amount_gmd OR OLD.scope IS NOT NEW.scope)
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.client_id, 'inbox', 'Job price updated',
                'A worker updated the proposed job price or details.',
                '/Pages/inbox.html', NEW.updated_at);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_worker_job_agreed
        AFTER UPDATE OF status ON work_agreements
        WHEN OLD.status IS NOT NEW.status AND NEW.status = 'agreed'
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.worker_id, 'inbox', 'Job price accepted',
                'The client accepted your proposed job price.', '/Pages/inbox.html', NEW.updated_at);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_client_job_started
        AFTER UPDATE OF status ON work_agreements
        WHEN OLD.status IS NOT NEW.status AND NEW.status = 'in_progress'
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.client_id, 'inbox', 'Work started',
                'The worker started your agreed job.', '/Pages/inbox.html', NEW.updated_at);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_client_work_submitted
        AFTER UPDATE OF status ON work_agreements
        WHEN OLD.status IS NOT NEW.status AND NEW.status = 'submitted'
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.client_id, 'inbox', 'Work ready for review',
                'The worker submitted the completed job for your review.',
                '/Pages/inbox.html', NEW.updated_at);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_worker_payment_reported
        AFTER UPDATE OF client_payment_reference ON work_agreements
        WHEN OLD.client_payment_reference IS NOT NEW.client_payment_reference
            AND NEW.client_payment_reference <> ''
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.worker_id, 'inbox', 'Payment reported',
                'The client reported paying you directly. Check your account before confirming.',
                '/Pages/inbox.html', NEW.updated_at);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_client_payment_confirmed
        AFTER UPDATE OF worker_payment_confirmed_at ON work_agreements
        WHEN OLD.worker_payment_confirmed_at IS NOT NEW.worker_payment_confirmed_at
            AND NEW.worker_payment_confirmed_at IS NOT NULL
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.client_id, 'inbox', 'Payment confirmed',
                'The worker confirmed receiving your direct payment.',
                '/Pages/inbox.html', NEW.updated_at);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_worker_job_completed
        AFTER UPDATE OF status ON work_agreements
        WHEN OLD.status IS NOT NEW.status AND NEW.status = 'released'
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.worker_id, 'inbox', 'Job approved',
                'The client approved the completed job.', '/Pages/inbox.html', NEW.updated_at);
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.client_id, 'inbox', 'Job marked complete',
                'The job was marked complete.', '/Pages/inbox.html', NEW.updated_at);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_disputed_job
        AFTER UPDATE OF status ON work_agreements
        WHEN OLD.status IS NOT NEW.status AND NEW.status = 'disputed'
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.worker_id, 'inbox', 'Job dispute reported',
                'A client reported an issue with an active job.',
                '/Pages/inbox.html', NEW.updated_at);
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            SELECT user_id, 'admin', 'New job dispute',
                'A client reported an issue that needs review.',
                '/Pages/admin.html', NEW.updated_at
            FROM admins;
        END;

        CREATE TRIGGER IF NOT EXISTS notify_closed_dispute
        AFTER UPDATE OF status ON work_agreements
        WHEN OLD.status IS NOT NEW.status AND NEW.status = 'refunded'
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.client_id, 'inbox', 'Dispute closed',
                'An administrator closed the job dispute.',
                '/Pages/inbox.html', NEW.updated_at);
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.worker_id, 'inbox', 'Dispute closed',
                'An administrator closed the job dispute.',
                '/Pages/inbox.html', NEW.updated_at);
        END;

        CREATE TRIGGER IF NOT EXISTS notify_new_customer_care_message
        AFTER INSERT ON customer_care_submissions
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            SELECT user_id, 'admin', 'New customer-care message',
                'A customer sent a support message, suggestion, or feedback.',
                '/Pages/admin.html', NEW.created_at
            FROM admins;
        END;

        CREATE TRIGGER IF NOT EXISTS notify_worker_new_review
        AFTER INSERT ON worker_reviews
        BEGIN
            INSERT INTO notifications (user_id, destination, title, body, href, created_at)
            VALUES (NEW.worker_id, 'inbox', 'New client review',
                'A client left a rating and feedback for your work.',
                '/Pages/inbox.html', NEW.created_at);
        END;
    `);

    function loadUser(request) {
        const token = readCookie(request, SESSION_COOKIE);
        if (!/^[a-f0-9]{64}$/.test(token)) return null;
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
        const row = database.prepare(`
            SELECT u.id, u.name, u.phone, u.avatar_data,
                   CASE WHEN a.user_id IS NOT NULL THEN 'admin' ELSE u.role END AS role,
                   p.skill, p.location, p.description, p.price,
                   p.application_status, p.review_note,
                   a.admin_level
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            LEFT JOIN worker_profiles p ON p.user_id = u.id
            LEFT JOIN admins a ON a.user_id = u.id
            WHERE s.token_hash = ? AND s.expires_at > ?
        `).get(tokenHash, Date.now());
        return row ? safeUser(row) : null;
    }

    function requireUser(request, response) {
        const user = loadUser(request);
        if (!user) {
            sendJson(response, 401, { error: "Sign in to continue." });
            return null;
        }
        return user;
    }

    function requireRole(user, role, response) {
        if (user.role !== role) {
            sendJson(response, 403, { error: `This action is only available to ${role}s.` });
            return false;
        }
        return true;
    }

    function requireAdminLevel(user, level, response) {
        if (user.role !== "admin" || user.adminLevel !== level) {
            sendJson(response, 403, { error: "This action requires owner administrator access." });
            return false;
        }
        return true;
    }

    function setSessionCookie(response, request, token) {
        const secure = process.env.NODE_ENV === "production" || Boolean(request.socket.encrypted);
        response.setHeader("Set-Cookie",
            `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DURATION_MS / 1000}${secure ? "; Secure" : ""}`);
    }

    function clearSessionCookie(response) {
        response.setHeader("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    }

    async function createSession(userId, response, request) {
        const token = crypto.randomBytes(32).toString("hex");
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
        const expiresAt = Date.now() + SESSION_DURATION_MS;
        database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
            .run(tokenHash, userId, expiresAt);
        setSessionCookie(response, request, token);
        return database.prepare(`
            SELECT u.id, u.name, u.phone, u.avatar_data,
                   CASE WHEN a.user_id IS NOT NULL THEN 'admin' ELSE u.role END AS role,
                   p.skill, p.location, p.description, p.price,
                   p.application_status, p.review_note,
                   a.admin_level
            FROM users u
            LEFT JOIN worker_profiles p ON p.user_id = u.id
            LEFT JOIN admins a ON a.user_id = u.id
            WHERE u.id = ?
        `).get(userId);
    }

    function releaseAgreement(agreementId, expectedStatus) {
        const agreement = database.prepare(`
            SELECT request_id, client_payment_reference, worker_payment_confirmed_at
            FROM work_agreements WHERE id = ? AND status = ?
        `).get(agreementId, expectedStatus);
        if (!agreement) throw new HttpError(409, "This agreement can no longer be completed.");
        if (!agreement.client_payment_reference || !agreement.worker_payment_confirmed_at) {
            throw new HttpError(409, "The worker must confirm direct payment before this job can be approved.");
        }
        database.exec("BEGIN");
        try {
            const updated = database.prepare(`
                UPDATE work_agreements
                SET status = 'released',
                    commission_gmd = CASE WHEN fee_status = 'paid' THEN commission_gmd ELSE 0 END,
                    worker_credit_gmd = 0,
                    fee_status = CASE WHEN fee_status = 'paid' THEN 'paid' ELSE 'not_due' END,
                    fee_wave_checkout_id = NULL, fee_wave_launch_url = NULL, updated_at = ?
                WHERE id = ? AND status = ? AND client_payment_reference <> ''
                    AND worker_payment_confirmed_at IS NOT NULL
            `).run(Date.now(), agreementId, expectedStatus);
            if (!Number(updated.changes)) throw new HttpError(409, "This agreement can no longer release funds.");
            database.prepare("UPDATE contact_requests SET status = 'closed' WHERE id = ?")
                .run(agreement.request_id);
            database.exec("COMMIT");
        } catch (error) {
            database.exec("ROLLBACK");
            throw error;
        }
    }

    async function handleApi(request, response, url) {
        const { pathname, searchParams } = url;

        if (pathname === "/api/health" && request.method === "GET") {
            sendJson(response, 200, { status: "ok" });
            return;
        }

        if (pathname === "/api/notifications" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user) return;
            const notifications = database.prepare(`
                SELECT id, destination, title, body, href, created_at, read_at
                FROM notifications WHERE user_id = ?
                ORDER BY created_at DESC, id DESC LIMIT 30
            `).all(user.id).map(item => ({
                id: Number(item.id),
                destination: item.destination,
                title: item.title,
                body: item.body,
                href: item.href,
                createdAt: new Date(item.created_at).toISOString(),
                read: item.read_at !== null
            }));
            const unreadByDestination = { inbox: 0, profile: 0, admin: 0 };
            const counts = database.prepare(`
                SELECT destination, COUNT(*) AS count
                FROM notifications WHERE user_id = ? AND read_at IS NULL
                GROUP BY destination
            `).all(user.id);
            for (const count of counts) {
                unreadByDestination[count.destination] = Number(count.count);
            }
            sendJson(response, 200, {
                notifications,
                unreadCount: Object.values(unreadByDestination).reduce((total, count) => total + count, 0),
                unreadByDestination
            }, { "Cache-Control": "private, no-store" });
            return;
        }

        const notificationReadMatch = pathname.match(/^\/api\/notifications\/(\d+)\/read$/);
        if (notificationReadMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user) return;
            const notificationId = Number(notificationReadMatch[1]);
            const updated = database.prepare(`
                UPDATE notifications SET read_at = ?
                WHERE id = ? AND user_id = ? AND read_at IS NULL
            `).run(Date.now(), notificationId, user.id);
            if (!Number(updated.changes) && !database.prepare(`
                SELECT 1 FROM notifications WHERE id = ? AND user_id = ?
            `).get(notificationId, user.id)) {
                throw new HttpError(404, "Notification not found.");
            }
            sendJson(response, 200, { id: notificationId, read: true });
            return;
        }

        if (pathname === "/api/notifications/read-all" && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user) return;
            const updated = database.prepare(`
                UPDATE notifications SET read_at = ?
                WHERE user_id = ? AND read_at IS NULL
            `).run(Date.now(), user.id);
            sendJson(response, 200, { updated: Number(updated.changes) });
            return;
        }

        if (pathname === "/api/portfolio-demo/validate" && request.method === "GET") {
            const token = searchParams.get("key") || "";
            const tokenHash = /^[A-Za-z0-9_-]{43}$/.test(token)
                ? crypto.createHash("sha256").update(token).digest("hex")
                : "";
            const activeLink = tokenHash && database.prepare(`
                SELECT 1 FROM portfolio_demo_links WHERE token_hash = ? AND revoked_at IS NULL
            `).get(tokenHash);
            if (!activeLink) throw new HttpError(404, "This demo link is invalid or has been revoked.");
            sendJson(response, 200, { valid: true });
            return;
        }

        const avatarMatch = pathname.match(/^\/api\/users\/(\d+)\/avatar$/);
        if (avatarMatch && request.method === "GET") {
            const userId = Number(avatarMatch[1]);
            const target = database.prepare(`
                SELECT u.id, u.role, u.avatar_data, u.avatar_mime, p.application_status
                FROM users u
                LEFT JOIN worker_profiles p ON p.user_id = u.id
                WHERE u.id = ?
            `).get(userId);
            if (!target || !target.avatar_data) {
                sendJson(response, 404, { error: "Profile photo not found." });
                return;
            }
            const viewer = loadUser(request);
            const isPublishedWorker = target.role === "worker" && target.application_status === "approved";
            const isRequestContact = viewer?.role === "worker" && target.role === "client" &&
                Boolean(database.prepare(`
                    SELECT 1 FROM contact_requests WHERE client_id = ? AND worker_id = ?
                `).get(userId, viewer.id));
            if (!isPublishedWorker && viewer?.id !== userId && viewer?.role !== "admin" && !isRequestContact) {
                sendJson(response, 404, { error: "Profile photo not found." });
                return;
            }
            const image = Buffer.from(target.avatar_data);
            response.writeHead(200, {
                "Content-Type": target.avatar_mime,
                "Content-Length": image.length,
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff"
            });
            response.end(image);
            return;
        }

        if (pathname === "/api/profile-picture" && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user) return;
            if (user.role !== "worker" && user.role !== "client") {
                sendJson(response, 403, { error: "Administrators cannot upload profile photos." });
                return;
            }
            const body = await readJson(request, Math.ceil(MAX_PROFILE_IMAGE_BYTES * 4 / 3) + 4096);
            const normalizedImage = await normalizeImage(body.image);
            database.prepare("UPDATE users SET avatar_data = ?, avatar_mime = 'image/jpeg' WHERE id = ?")
                .run(normalizedImage, user.id);
            sendJson(response, 200, {
                avatarUrl: `/api/users/${user.id}/avatar`,
                mimeType: "image/jpeg"
            });
            return;
        }

        if (pathname === "/api/profile-picture" && request.method === "DELETE") {
            const user = requireUser(request, response);
            if (!user) return;
            if (user.role !== "worker" && user.role !== "client") {
                sendJson(response, 403, { error: "Administrators cannot manage profile photos." });
                return;
            }
            database.prepare("UPDATE users SET avatar_data = NULL, avatar_mime = NULL WHERE id = ?")
                .run(user.id);
            sendJson(response, 200, { ok: true });
            return;
        }

        if (pathname === "/api/worker-portfolio" && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "worker", response)) return;
            const body = await readJson(request, Math.ceil(MAX_PROFILE_IMAGE_BYTES * 4 / 3) + 4096);
            const caption = stringValue(body.caption).slice(0, 300);
            const image = await normalizeImage(body.image);
            const slots = database.prepare("SELECT slot FROM worker_portfolio WHERE worker_id = ?")
                .all(user.id).map(row => Number(row.slot));
            const slot = [1, 2].find(value => !slots.includes(value));
            if (!slot) throw new HttpError(409, "A worker profile can contain at most two work photos.");
            let created;
            try {
                created = database.prepare(`
                    INSERT INTO worker_portfolio (worker_id, slot, image_data, image_mime, caption, created_at)
                    VALUES (?, ?, ?, 'image/jpeg', ?, ?)
                `).run(user.id, slot, image, caption, Date.now());
            } catch (error) {
                if (error.code === "ERR_SQLITE_ERROR" &&
                    error.message.includes("worker_portfolio.worker_id, worker_portfolio.slot")) {
                    throw new HttpError(409, "A worker profile can contain at most two work photos.");
                }
                throw error;
            }
            sendJson(response, 201, { id: Number(created.lastInsertRowid), caption });
            return;
        }

        if (pathname === "/api/worker-portfolio" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user || user.role !== "worker") {
                sendJson(response, 403, { error: "Only workers can manage portfolio photos." });
                return;
            }
            const photos = database.prepare(`
                SELECT id, image_data, image_mime, caption, created_at FROM worker_portfolio
                WHERE worker_id = ? ORDER BY created_at DESC
            `).all(user.id).map(photo => ({
                id: Number(photo.id),
                imageData: Buffer.from(photo.image_data).toString("base64"),
                mimeType: photo.image_mime,
                caption: photo.caption,
                createdAt: new Date(photo.created_at).toISOString()
            }));
            sendJson(response, 200, { photos });
            return;
        }

        const portfolioMatch = pathname.match(/^\/api\/worker-portfolio\/(\d+)$/);
        if (portfolioMatch && request.method === "DELETE") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "worker", response)) return;
            const removed = database.prepare(`
                DELETE FROM worker_portfolio WHERE id = ? AND worker_id = ?
            `).run(Number(portfolioMatch[1]), user.id);
            if (!Number(removed.changes)) throw new HttpError(404, "Work photo not found.");
            sendJson(response, 200, { ok: true });
            return;
        }

        const portfolioCommentsMatch = pathname.match(/^\/api\/portfolio\/(\d+)\/comments$/);
        if (portfolioCommentsMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "client", response)) return;
            const body = await readJson(request);
            const comment = validateText(body.comment, "Comment", 2, 500);
            const photo = database.prepare(`
                SELECT p.worker_id FROM worker_portfolio p
                JOIN worker_profiles w ON w.user_id = p.worker_id
                WHERE p.id = ? AND w.application_status = 'approved'
            `).get(Number(portfolioCommentsMatch[1]));
            if (!photo) throw new HttpError(404, "Work photo not found.");
            if (!database.prepare(`
                SELECT 1 FROM contact_requests WHERE client_id = ? AND worker_id = ?
            `).get(user.id, photo.worker_id)) {
                throw new HttpError(403, "Contact the worker before commenting on their work.");
            }
            const created = database.prepare(`
                INSERT INTO portfolio_comments (portfolio_id, author_id, comment, created_at)
                VALUES (?, ?, ?, ?)
            `).run(Number(portfolioCommentsMatch[1]), user.id, comment, Date.now());
            sendJson(response, 201, { id: Number(created.lastInsertRowid), comment });
            return;
        }

        if (pathname === "/api/session" && request.method === "GET") {
            database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
            const user = loadUser(request);
            sendJson(response, 200, { user });
            return;
        }

        if (pathname === "/api/auth/register" && request.method === "POST") {
            const body = await readJson(request, Math.ceil(MAX_PROFILE_IMAGE_BYTES * 4 / 3) + MAX_BODY_BYTES);
            const role = body.role;
            if (role !== "client" && role !== "worker") {
                throw new HttpError(400, "Choose client or worker account type.");
            }
            if (role === "worker" && !body.image) {
                throw new HttpError(400, "A profile photo is required for worker accounts.");
            }
            const avatarData = role === "worker" ? await normalizeImage(body.image) : null;
            const name = validateText(body.name, "Name", 2, 80);
            const phone = validatePhone(body.phone);
            const password = validateText(body.password, "Password", 8, 128);
            const referralCode = stringValue(body.referralCode).toUpperCase();
            const referral = referralCode
                ? database.prepare("SELECT id FROM referral_codes WHERE code = ?").get(referralCode)
                : null;
            if (referralCode && !referral) throw new HttpError(400, "That referral link is no longer valid.");
            const profile = role === "worker" ? {
                skill: validateText(body.skill, "Skill", 2, 80),
                location: validateText(body.location, "Location", 2, 120),
                description: stringValue(body.description).slice(0, 500),
                price: stringValue(body.price).slice(0, 80)
            } : null;

            const salt = crypto.randomBytes(16).toString("hex");
            const passwordHash = (await scrypt(password, salt, 64)).toString("hex");
            let userId;
            try {
                database.exec("BEGIN");
                const result = database.prepare(`
                    INSERT INTO users
                        (name, phone, password_salt, password_hash, role, created_at, avatar_data, avatar_mime)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                `).run(name, phone, salt, passwordHash, role, Date.now(),
                    avatarData, avatarData ? "image/jpeg" : null);
                userId = Number(result.lastInsertRowid);
                if (profile) {
                    database.prepare(`
                        INSERT INTO worker_profiles
                            (user_id, skill, location, description, price, application_status)
                        VALUES (?, ?, ?, ?, ?, 'pending')
                    `).run(userId, profile.skill, profile.location, profile.description, profile.price);
                }
                if (referral) {
                    database.prepare(`
                        INSERT INTO referral_events (referral_id, event_type, user_id, created_at)
                        VALUES (?, 'signup', ?, ?)
                    `).run(referral.id, userId, Date.now());
                }
                database.exec("COMMIT");
            } catch (error) {
                database.exec("ROLLBACK");
                if (database.prepare("SELECT 1 FROM users WHERE phone = ?").get(phone)) {
                    throw new HttpError(409, "An account with this phone number already exists.");
                }
                throw error;
            }

            const user = await createSession(userId, response, request);
            sendJson(response, 201, { user: safeUser(user) });
            return;
        }

        if (pathname === "/api/auth/login" && request.method === "POST") {
            const body = await readJson(request);
            const phone = validatePhone(body.phone);
            const password = validateText(body.password, "Password", 1, 128);
            const account = database.prepare(`
                SELECT id, password_salt, password_hash FROM users WHERE phone = ?
            `).get(phone);
            if (!account) throw new HttpError(401, "Phone number or password is incorrect.");
            const candidateHash = await scrypt(password, account.password_salt, 64);
            const storedHash = Buffer.from(account.password_hash, "hex");
            if (candidateHash.length !== storedHash.length || !crypto.timingSafeEqual(candidateHash, storedHash)) {
                throw new HttpError(401, "Phone number or password is incorrect.");
            }
            const user = await createSession(Number(account.id), response, request);
            sendJson(response, 200, { user: safeUser(user) });
            return;
        }

        if (pathname === "/api/auth/password-reset" && request.method === "POST") {
            const body = await readJson(request);
            const phone = validatePhone(body.phone);
            const code = stringValue(body.code);
            const newPassword = validateText(body.newPassword, "New password", 12, 128);
            if (!/^\d{8}$/.test(code)) {
                throw new HttpError(400, "The recovery code is invalid or expired.");
            }
            const reset = database.prepare(`
                SELECT r.id, r.user_id, r.code_salt, r.code_hash, r.attempts
                FROM password_resets r
                JOIN users u ON u.id = r.user_id
                WHERE u.phone = ? AND r.expires_at > ? AND r.attempts < 5
                ORDER BY r.id DESC
                LIMIT 1
            `).get(phone, Date.now());
            if (!reset) {
                throw new HttpError(400, "The recovery code is invalid or expired.");
            }
            const attempt = database.prepare(`
                UPDATE password_resets SET attempts = attempts + 1
                WHERE id = ? AND attempts < 5 AND expires_at > ?
            `).run(reset.id, Date.now());
            if (Number(attempt.changes) === 0) {
                throw new HttpError(400, "The recovery code is invalid or expired.");
            }
            const submittedCodeHash = await scrypt(code, reset.code_salt, 64);
            const storedCodeHash = Buffer.from(reset.code_hash, "hex");
            if (submittedCodeHash.length !== storedCodeHash.length ||
                !crypto.timingSafeEqual(submittedCodeHash, storedCodeHash)) {
                throw new HttpError(400, "The recovery code is invalid or expired.");
            }

            const passwordSalt = crypto.randomBytes(16).toString("hex");
            const passwordHash = (await scrypt(newPassword, passwordSalt, 64)).toString("hex");
            database.exec("BEGIN");
            try {
                const consumed = database.prepare(`
                    DELETE FROM password_resets WHERE id = ? AND expires_at > ? AND attempts <= 5
                `).run(reset.id, Date.now());
                if (Number(consumed.changes) === 0) {
                    throw new HttpError(400, "The recovery code is invalid or expired.");
                }
                database.prepare(`
                    UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?
                `).run(passwordSalt, passwordHash, reset.user_id);
                database.prepare("DELETE FROM sessions WHERE user_id = ?").run(reset.user_id);
                database.prepare("DELETE FROM password_resets WHERE user_id = ?").run(reset.user_id);
                database.exec("COMMIT");
            } catch (error) {
                database.exec("ROLLBACK");
                throw error;
            }
            clearSessionCookie(response);
            sendJson(response, 200, { ok: true });
            return;
        }

        if (pathname === "/api/auth/logout" && request.method === "POST") {
            const token = readCookie(request, SESSION_COOKIE);
            if (/^[a-f0-9]{64}$/.test(token)) {
                const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
                database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
            }
            clearSessionCookie(response);
            sendJson(response, 200, { ok: true });
            return;
        }

        if (pathname === "/api/customer-care" && request.method === "POST") {
            const body = await readJson(request);
            const name = validateText(body.name, "Name", 2, 80);
            const phone = validatePhone(body.phone);
            const category = body.category;
            if (!["support", "missing_service", "feedback"].includes(category)) {
                throw new HttpError(400, "Choose a valid customer care request type.");
            }
            const skillValue = stringValue(body.skill);
            const locationValue = stringValue(body.location);
            const skill = skillValue ? validateText(skillValue, "Skill", 2, 80) : null;
            const location = locationValue ? validateText(locationValue, "Location", 2, 120) : null;
            if (category === "missing_service" && !skill && !location) {
                throw new HttpError(400, "Enter a missing skill, a location, or both.");
            }
            const message = validateText(body.message, "Message", 5, 2000);
            const result = database.prepare(`
                INSERT INTO customer_care_submissions
                    (name, phone, category, skill, location, message, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(name, phone, category, skill, location, message, Date.now());
            sendJson(response, 201, { id: Number(result.lastInsertRowid), status: "new" });
            return;
        }

        const referralVisitMatch = pathname.match(/^\/api\/referrals\/([A-Z0-9]{6,16})\/visit$/i);
        if (referralVisitMatch && request.method === "POST") {
            const code = referralVisitMatch[1].toUpperCase();
            const referral = database.prepare("SELECT id FROM referral_codes WHERE code = ?").get(code);
            if (!referral) throw new HttpError(404, "Referral link not found.");
            database.prepare(`
                INSERT INTO referral_events (referral_id, event_type, created_at)
                VALUES (?, 'visit', ?)
            `).run(referral.id, Date.now());
            sendJson(response, 200, { ok: true });
            return;
        }

        const workerProfileMatch = pathname.match(/^\/api\/workers\/(\d+)$/);
        if (workerProfileMatch && request.method === "GET") {
            const workerId = Number(workerProfileMatch[1]);
            const worker = database.prepare(`
                SELECT u.id, u.name, u.avatar_data, p.skill, p.location, p.description, p.price
                FROM users u JOIN worker_profiles p ON p.user_id = u.id
                WHERE u.id = ? AND p.application_status = 'approved'
            `).get(workerId);
            if (!worker) throw new HttpError(404, "Worker profile not found.");
            const reviewRows = database.prepare(`
                SELECT r.rating, r.feedback, r.created_at, u.name AS reviewer_name
                FROM worker_reviews r JOIN users u ON u.id = r.reviewer_id
                WHERE r.worker_id = ? ORDER BY r.created_at DESC LIMIT 100
            `).all(workerId);
            const photos = database.prepare(`
                SELECT id, image_data, image_mime, caption, created_at
                FROM worker_portfolio WHERE worker_id = ? ORDER BY created_at DESC
            `).all(workerId).map(photo => ({
                id: Number(photo.id),
                imageData: Buffer.from(photo.image_data).toString("base64"),
                mimeType: photo.image_mime,
                caption: photo.caption,
                comments: database.prepare(`
                    SELECT c.comment, c.created_at, u.name AS author_name
                    FROM portfolio_comments c JOIN users u ON u.id = c.author_id
                    WHERE c.portfolio_id = ? ORDER BY c.created_at ASC
                `).all(photo.id).map(comment => ({
                    comment: comment.comment,
                    authorName: comment.author_name,
                    createdAt: new Date(comment.created_at).toISOString()
                }))
            }));
            sendJson(response, 200, {
                worker: {
                    id: Number(worker.id),
                    name: worker.name,
                    skill: worker.skill,
                    location: worker.location,
                    description: worker.description,
                    price: worker.price,
                    avatarUrl: worker.avatar_data ? `/api/users/${worker.id}/avatar` : null,
                    averageRating: reviewRows.length
                        ? Number((reviewRows.reduce((sum, review) => sum + review.rating, 0) / reviewRows.length).toFixed(1))
                        : null,
                    reviewCount: reviewRows.length,
                    reviews: reviewRows.map(review => ({
                        rating: review.rating,
                        feedback: review.feedback,
                        reviewerName: review.reviewer_name,
                        createdAt: new Date(review.created_at).toISOString()
                    })),
                    photos
                }
            });
            return;
        }

        if (pathname === "/api/workers" && request.method === "GET") {
            const skill = stringValue(searchParams.get("skill"));
            const location = stringValue(searchParams.get("location"));
            const rows = database.prepare(`
                SELECT u.id, u.name, p.skill, p.location, p.description, p.price,
                       (u.avatar_data IS NOT NULL) AS has_avatar
                FROM worker_profiles p
                JOIN users u ON u.id = p.user_id
                WHERE p.application_status = 'approved'
                  AND (? = '' OR instr(lower(p.skill), lower(?)) > 0)
                  AND (? = '' OR instr(lower(p.location), lower(?)) > 0)
                ORDER BY u.name COLLATE NOCASE
                LIMIT 100
            `).all(skill, skill, location, location).map(worker => ({
                ...worker,
                avatarUrl: worker.has_avatar ? `/api/users/${worker.id}/avatar` : null,
                profileUrl: `/Pages/worker.html?id=${worker.id}`,
                averageRating: Number(database.prepare(`
                    SELECT ROUND(AVG(rating), 1) AS rating
                    FROM worker_reviews WHERE worker_id = ?
                `).get(worker.id).rating) || null,
                reviewCount: Number(database.prepare(`
                    SELECT COUNT(*) AS count FROM worker_reviews WHERE worker_id = ?
                `).get(worker.id).count)
            }));
            sendJson(response, 200, { workers: rows });
            return;
        }

        if (pathname === "/api/admin/applications" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "admin", response)) return;
            const applications = database.prepare(`
                SELECT u.id, u.name, u.phone, u.created_at,
                       (u.avatar_data IS NOT NULL) AS has_avatar,
                       p.skill, p.location, p.description, p.price,
                       p.application_status, p.review_note
                FROM worker_profiles p
                JOIN users u ON u.id = p.user_id
                WHERE p.application_status IN ('pending', 'rejected')
                ORDER BY CASE p.application_status WHEN 'pending' THEN 0 ELSE 1 END,
                         u.created_at ASC
            `).all().map(row => ({
                id: row.id,
                name: row.name,
                phone: row.phone,
                createdAt: new Date(row.created_at).toISOString(),
                skill: row.skill,
                location: row.location,
                description: row.description,
                price: row.price,
                status: row.application_status,
                reviewNote: row.review_note,
                avatarUrl: row.has_avatar ? `/api/users/${row.id}/avatar` : null
            }));
            sendJson(response, 200, { applications });
            return;
        }

        if (pathname === "/api/admin/customer-care" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "admin", response)) return;
            const submissions = database.prepare(`
                SELECT id, name, phone, category, skill, location, message,
                       status, created_at, reviewed_at
                FROM customer_care_submissions
                ORDER BY CASE status WHEN 'new' THEN 0 ELSE 1 END, created_at DESC
            `).all().map(row => ({
                id: row.id,
                name: row.name,
                phone: row.phone,
                category: row.category,
                skill: row.skill,
                location: row.location,
                message: row.message,
                status: row.status,
                createdAt: new Date(row.created_at).toISOString(),
                reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null
            }));
            sendJson(response, 200, { submissions });
            return;
        }

        const customerCareMatch = pathname.match(/^\/api\/admin\/customer-care\/(\d+)$/);
        if (customerCareMatch && request.method === "PATCH") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "admin", response)) return;
            const body = await readJson(request);
            if (body.status !== "reviewed") {
                throw new HttpError(400, "Customer care status must be reviewed.");
            }
            const result = database.prepare(`
                UPDATE customer_care_submissions
                SET status = 'reviewed', reviewed_at = ?, reviewed_by = ?
                WHERE id = ?
            `).run(Date.now(), user.id, Number(customerCareMatch[1]));
            if (Number(result.changes) === 0) {
                throw new HttpError(404, "Customer care submission not found.");
            }
            sendJson(response, 200, { id: Number(customerCareMatch[1]), status: "reviewed" });
            return;
        }

        if (pathname === "/api/admin/conversations" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "admin", response)) return;
            const messages = database.prepare(`
                SELECT m.id, m.request_id, m.sender_id, m.message, m.audio_mime,
                       m.created_at, u.name AS sender_name, c.name AS client_name, w.name AS worker_name,
                       r.status AS request_status
                FROM request_messages m
                JOIN users u ON u.id = m.sender_id
                JOIN contact_requests r ON r.id = m.request_id
                JOIN users c ON c.id = r.client_id
                JOIN users w ON w.id = r.worker_id
                ORDER BY m.created_at DESC LIMIT 1000
            `).all().map(message => ({
                id: Number(message.id),
                requestId: Number(message.request_id),
                senderId: Number(message.sender_id),
                senderName: message.sender_name,
                clientName: message.client_name,
                workerName: message.worker_name,
                requestStatus: message.request_status,
                message: message.message,
                audioMime: message.audio_mime,
                audioUrl: message.audio_mime ? `/api/messages/${message.id}/audio` : null,
                createdAt: new Date(message.created_at).toISOString()
            }));
            sendJson(response, 200, { messages });
            return;
        }

        if (pathname === "/api/admin/referrals" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user || !requireAdminLevel(user, "owner", response)) return;
            const referrals = database.prepare(`
                SELECT r.id, r.code, r.promoter_name, r.promoter_phone, r.created_at,
                       SUM(CASE WHEN e.event_type = 'visit' THEN 1 ELSE 0 END) AS visits,
                       SUM(CASE WHEN e.event_type = 'signup' THEN 1 ELSE 0 END) AS signups
                FROM referral_codes r LEFT JOIN referral_events e ON e.referral_id = r.id
                GROUP BY r.id ORDER BY r.created_at DESC
            `).all().map(referral => ({
                id: Number(referral.id),
                code: referral.code,
                promoterName: referral.promoter_name,
                promoterPhone: referral.promoter_phone,
                visits: Number(referral.visits),
                signups: Number(referral.signups),
                createdAt: new Date(referral.created_at).toISOString(),
                shareUrl: `/index.html?ref=${encodeURIComponent(referral.code)}`
            }));
            sendJson(response, 200, { referrals });
            return;
        }

        if (pathname === "/api/admin/portfolio-demo" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user || !requireAdminLevel(user, "owner", response)) return;
            const activeLink = database.prepare(`
                SELECT created_at FROM portfolio_demo_links
                WHERE revoked_at IS NULL ORDER BY id DESC LIMIT 1
            `).get();
            sendJson(response, 200, {
                active: Boolean(activeLink),
                createdAt: activeLink ? new Date(activeLink.created_at).toISOString() : null
            });
            return;
        }

        if (pathname === "/api/admin/portfolio-demo" && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireAdminLevel(user, "owner", response)) return;
            const token = crypto.randomBytes(32).toString("base64url");
            const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
            const createdAt = Date.now();
            database.exec("BEGIN");
            try {
                database.prepare(`
                    UPDATE portfolio_demo_links SET revoked_at = ?
                    WHERE revoked_at IS NULL
                `).run(createdAt);
                database.prepare(`
                    INSERT INTO portfolio_demo_links (token_hash, created_by, created_at)
                    VALUES (?, ?, ?)
                `).run(tokenHash, user.id, createdAt);
                database.exec("COMMIT");
            } catch (error) {
                database.exec("ROLLBACK");
                throw error;
            }
            sendJson(response, 201, {
                shareUrl: `/portfolio-demo?key=${encodeURIComponent(token)}`,
                createdAt: new Date(createdAt).toISOString()
            });
            return;
        }

        if (pathname === "/api/admin/portfolio-demo" && request.method === "DELETE") {
            const user = requireUser(request, response);
            if (!user || !requireAdminLevel(user, "owner", response)) return;
            database.prepare(`
                UPDATE portfolio_demo_links SET revoked_at = ?
                WHERE revoked_at IS NULL
            `).run(Date.now());
            sendJson(response, 200, { active: false });
            return;
        }

        if (pathname === "/api/admin/referrals" && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireAdminLevel(user, "owner", response)) return;
            const body = await readJson(request);
            const promoterName = validateText(body.promoterName, "Promoter name", 2, 80);
            const promoterPhone = validatePhone(body.promoterPhone);
            const code = crypto.randomBytes(6).toString("hex").toUpperCase();
            const created = database.prepare(`
                INSERT INTO referral_codes (code, promoter_name, promoter_phone, created_by, created_at)
                VALUES (?, ?, ?, ?, ?)
            `).run(code, promoterName, promoterPhone, user.id, Date.now());
            sendJson(response, 201, {
                id: Number(created.lastInsertRowid),
                code,
                promoterName,
                promoterPhone,
                shareUrl: `/index.html?ref=${encodeURIComponent(code)}`
            });
            return;
        }

        if (pathname === "/api/admin/admins" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user || !requireAdminLevel(user, "owner", response)) return;
            const admins = database.prepare(`
                SELECT u.id, u.name, u.phone, a.admin_level, a.created_at
                FROM admins a JOIN users u ON u.id = a.user_id
                ORDER BY CASE a.admin_level WHEN 'owner' THEN 0 ELSE 1 END, u.name COLLATE NOCASE
            `).all().map(admin => ({
                id: admin.id,
                name: admin.name,
                phone: admin.phone,
                level: admin.admin_level,
                createdAt: new Date(admin.created_at).toISOString()
            }));
            sendJson(response, 200, { admins });
            return;
        }

        if (pathname === "/api/admin/password-resets" && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireAdminLevel(user, "owner", response)) return;
            const body = await readJson(request);
            const phone = validatePhone(body.phone);
            const account = database.prepare("SELECT id FROM users WHERE phone = ?").get(phone);
            if (!account) throw new HttpError(404, "No account uses that phone number.");

            const recoveryCode = crypto.randomInt(0, 100_000_000).toString().padStart(8, "0");
            const codeSalt = crypto.randomBytes(16).toString("hex");
            const codeHash = (await scrypt(recoveryCode, codeSalt, 64)).toString("hex");
            const expiresAt = Date.now() + 15 * 60 * 1000;
            database.exec("BEGIN");
            try {
                database.prepare("DELETE FROM password_resets WHERE user_id = ?").run(account.id);
                database.prepare(`
                    INSERT INTO password_resets
                        (user_id, code_salt, code_hash, expires_at, created_by)
                    VALUES (?, ?, ?, ?, ?)
                `).run(account.id, codeSalt, codeHash, expiresAt, user.id);
                database.exec("COMMIT");
            } catch (error) {
                database.exec("ROLLBACK");
                throw error;
            }
            sendJson(response, 201, {
                recoveryCode,
                expiresAt: new Date(expiresAt).toISOString()
            });
            return;
        }

        if (pathname === "/api/admin/admins" && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireAdminLevel(user, "owner", response)) return;
            const body = await readJson(request);
            const name = validateText(body.name, "Name", 2, 80);
            const phone = validatePhone(body.phone);
            const password = validateText(body.password, "Admin password", 12, 128);
            const salt = crypto.randomBytes(16).toString("hex");
            const passwordHash = (await scrypt(password, salt, 64)).toString("hex");
            let moderatorId;
            try {
                database.exec("BEGIN");
                const result = database.prepare(`
                    INSERT INTO users (name, phone, password_salt, password_hash, role, created_at)
                    VALUES (?, ?, ?, ?, 'client', ?)
                `).run(name, phone, salt, passwordHash, Date.now());
                moderatorId = Number(result.lastInsertRowid);
                database.prepare(`
                    INSERT INTO admins (user_id, created_at, admin_level)
                    VALUES (?, ?, 'moderator')
                `).run(moderatorId, Date.now());
                database.exec("COMMIT");
            } catch (error) {
                database.exec("ROLLBACK");
                if (database.prepare("SELECT 1 FROM users WHERE phone = ?").get(phone)) {
                    throw new HttpError(409, "An account with this phone number already exists.");
                }
                throw error;
            }
            sendJson(response, 201, { id: moderatorId, name, phone, level: "moderator" });
            return;
        }

        const adminMatch = pathname.match(/^\/api\/admin\/admins\/(\d+)$/);
        if (adminMatch && request.method === "DELETE") {
            const user = requireUser(request, response);
            if (!user || !requireAdminLevel(user, "owner", response)) return;
            const result = database.prepare(`
                DELETE FROM users
                WHERE id = ? AND id != ?
                  AND id IN (SELECT user_id FROM admins WHERE admin_level = 'moderator')
            `).run(Number(adminMatch[1]), user.id);
            if (Number(result.changes) === 0) {
                throw new HttpError(404, "Minor admin not found.");
            }
            sendJson(response, 200, { ok: true });
            return;
        }

        if (pathname === "/api/admin/workers" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "admin", response)) return;
            const workers = database.prepare(`
                SELECT u.id, u.name, u.phone, p.skill, p.location,
                       p.application_status, (u.avatar_data IS NOT NULL) AS has_avatar
                FROM users u
                JOIN worker_profiles p ON p.user_id = u.id
                ORDER BY u.name COLLATE NOCASE
            `).all().map(worker => ({
                id: worker.id,
                name: worker.name,
                phone: worker.phone,
                skill: worker.skill,
                location: worker.location,
                status: worker.application_status,
                avatarUrl: worker.has_avatar ? `/api/users/${worker.id}/avatar` : null
            }));
            sendJson(response, 200, { workers });
            return;
        }

        const workerAdminMatch = pathname.match(/^\/api\/admin\/workers\/(\d+)$/);
        if (workerAdminMatch && request.method === "DELETE") {
            const user = requireUser(request, response);
            if (!user || !requireAdminLevel(user, "owner", response)) return;
            const result = database.prepare(`
                DELETE FROM users
                WHERE id = ? AND role = 'worker'
                  AND EXISTS (SELECT 1 FROM worker_profiles WHERE user_id = users.id)
            `).run(Number(workerAdminMatch[1]));
            if (Number(result.changes) === 0) {
                throw new HttpError(404, "Worker account not found.");
            }
            sendJson(response, 200, { ok: true });
            return;
        }

        const applicationMatch = pathname.match(/^\/api\/admin\/applications\/(\d+)$/);
        if (applicationMatch && request.method === "PATCH") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "admin", response)) return;
            const body = await readJson(request);
            if (body.status !== "approved" && body.status !== "rejected") {
                throw new HttpError(400, "Choose approved or rejected.");
            }
            if (body.status === "approved" &&
                (body.phoneVerified !== true || body.skillVerified !== true)) {
                throw new HttpError(400, "Verify the applicant's phone and skill before approving.");
            }
            const note = validateText(
                body.note,
                body.status === "approved" ? "Verification note" : "Review reason",
                body.status === "approved" ? 8 : 3,
                500
            );
            const result = database.prepare(`
                UPDATE worker_profiles
                SET application_status = ?, review_note = ?, reviewed_at = ?
                WHERE user_id = ? AND application_status IN ('pending', 'rejected')
            `).run(body.status, note, Date.now(), Number(applicationMatch[1]));
            if (Number(result.changes) === 0) {
                throw new HttpError(404, "Pending worker application not found.");
            }
            sendJson(response, 200, {
                workerId: Number(applicationMatch[1]),
                status: body.status
            });
            return;
        }

        if (pathname === "/api/requests" && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "client", response)) return;
            const body = await readJson(request);
            const workerId = Number(body.workerId);
            if (!Number.isSafeInteger(workerId) || workerId <= 0 || workerId === user.id) {
                throw new HttpError(400, "Choose a valid worker.");
            }
            const message = validateText(body.message, "Message", 5, 2000);
            if (!database.prepare(`
                SELECT 1 FROM worker_profiles
                WHERE user_id = ? AND application_status = 'approved'
            `).get(workerId)) {
                throw new HttpError(404, "That worker profile could not be found.");
            }
            const result = database.prepare(`
                INSERT INTO contact_requests (client_id, worker_id, message, created_at)
                VALUES (?, ?, ?, ?)
            `).run(user.id, workerId, message, Date.now());
            sendJson(response, 201, { requestId: Number(result.lastInsertRowid) });
            return;
        }

        if (pathname === "/api/requests" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user) return;
            if (user.role !== "worker" && user.role !== "client") {
                sendJson(response, 403, { error: "This action is not available to administrators." });
                return;
            }
            if (user.role === "worker" &&
                user.workerProfile.applicationStatus !== "approved") {
                sendJson(response, 403, { error: "Your worker application must be approved before using the inbox." });
                return;
            }
            const rows = user.role === "worker"
                ? database.prepare(`
                    SELECT r.id, r.message, r.status, r.created_at,
                           c.name AS contact_name, c.phone AS contact_phone,
                           c.id AS contact_id,
                           (c.avatar_data IS NOT NULL) AS contact_has_avatar,
                           p.skill, p.location, a.id AS agreement_id,
                           a.amount_gmd, a.scope AS agreement_scope, a.status AS agreement_status,
                           NULL AS worker_payment_phone,
                           a.client_payment_reference, a.worker_payment_confirmed_at,
                           a.dispute_reason,
                           EXISTS(SELECT 1 FROM worker_reviews v WHERE v.request_id = r.id) AS has_review
                    FROM contact_requests r
                    JOIN users c ON c.id = r.client_id
                    JOIN worker_profiles p ON p.user_id = r.worker_id
                    LEFT JOIN work_agreements a ON a.request_id = r.id
                    WHERE r.worker_id = ?
                    ORDER BY r.created_at DESC
                `).all(user.id)
                : database.prepare(`
                    SELECT r.id, r.message, r.status, r.created_at,
                           w.name AS contact_name, NULL AS contact_phone,
                           CASE WHEN a.status IN ('agreed', 'in_progress', 'submitted')
                                THEN w.phone ELSE NULL END AS worker_payment_phone,
                           w.id AS contact_id,
                           (w.avatar_data IS NOT NULL) AS contact_has_avatar,
                           p.skill, p.location, a.id AS agreement_id,
                           a.amount_gmd, a.scope AS agreement_scope, a.status AS agreement_status,
                           a.client_payment_reference, a.worker_payment_confirmed_at,
                           a.dispute_reason,
                           EXISTS(SELECT 1 FROM worker_reviews v WHERE v.request_id = r.id) AS has_review
                    FROM contact_requests r
                    JOIN users w ON w.id = r.worker_id
                    JOIN worker_profiles p ON p.user_id = r.worker_id
                    LEFT JOIN work_agreements a ON a.request_id = r.id
                    WHERE r.client_id = ?
                    ORDER BY r.created_at DESC
                `).all(user.id);
            sendJson(response, 200, {
                requests: rows.map(row => ({
                    id: row.id,
                    message: row.message,
                    status: row.status,
                    createdAt: new Date(row.created_at).toISOString(),
                    contactName: row.contact_name,
                    contactPhone: row.contact_phone,
                    workerPaymentPhone: row.worker_payment_phone,
                    contactAvatarUrl: row.contact_has_avatar
                        ? `/api/users/${row.contact_id}/avatar`
                        : null,
                    skill: row.skill,
                    location: row.location,
                    hasReview: Boolean(row.has_review),
                    agreement: row.agreement_id ? {
                        id: Number(row.agreement_id),
                        amountGmd: Number(row.amount_gmd),
                        scope: row.agreement_scope,
                        status: row.agreement_status === "refunded" ? "closed" : row.agreement_status,
                        clientPaymentReference: row.client_payment_reference,
                        workerPaymentConfirmed: Boolean(row.worker_payment_confirmed_at),
                        disputeReason: row.dispute_reason
                    } : null
                }))
            });
            return;
        }

        const messageAudioMatch = pathname.match(/^\/api\/messages\/(\d+)\/audio$/);
        if (messageAudioMatch && request.method === "GET") {
            const user = requireUser(request, response);
            const audio = database.prepare(`
                SELECT m.audio_data, m.audio_mime, r.client_id, r.worker_id
                FROM request_messages m JOIN contact_requests r ON r.id = m.request_id
                WHERE m.id = ?
            `).get(Number(messageAudioMatch[1]));
            if (!audio || !audio.audio_data ||
                (user.role !== "admin" && user.id !== audio.client_id && user.id !== audio.worker_id)) {
                throw new HttpError(404, "Voice note not found.");
            }
            const data = Buffer.from(audio.audio_data, "base64");
            response.writeHead(200, {
                "Content-Type": audio.audio_mime,
                "Content-Length": data.length,
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff"
            });
            response.end(data);
            return;
        }

        const requestMessagesMatch = pathname.match(/^\/api\/requests\/(\d+)\/messages$/);
        if (requestMessagesMatch &&
            (request.method === "GET" || request.method === "POST")) {
            const user = requireUser(request, response);
            if (!user || (user.role !== "worker" && user.role !== "client")) {
                sendJson(response, 403, { error: "Only clients and workers can use this conversation." });
                return;
            }
            const requestId = Number(requestMessagesMatch[1]);
            const conversation = database.prepare(`
                SELECT id FROM contact_requests
                WHERE id = ? AND (client_id = ? OR worker_id = ?)
            `).get(requestId, user.id, user.id);
            if (!conversation) throw new HttpError(404, "Conversation not found.");

            if (request.method === "GET") {
                const messages = database.prepare(`
                    SELECT m.id, m.sender_id, m.message, m.audio_mime,
                           m.created_at, u.name AS sender_name
                    FROM request_messages m JOIN users u ON u.id = m.sender_id
                    WHERE m.request_id = ? ORDER BY m.created_at ASC, m.id ASC LIMIT 500
                `).all(requestId).map(message => ({
                    id: Number(message.id),
                    senderId: Number(message.sender_id),
                    senderName: message.sender_name,
                    message: message.message,
                    audioMime: message.audio_mime,
                    audioUrl: message.audio_mime ? `/api/messages/${message.id}/audio` : null,
                    createdAt: new Date(message.created_at).toISOString()
                }));
                sendJson(response, 200, { messages });
                return;
            }

            const body = await readJson(request, Math.ceil(1.5 * 1024 * 1024 * 4 / 3) + 8192);
            const message = stringValue(body.message);
            const audioData = typeof body.audioData === "string" ? body.audioData : "";
            let audioMime = "";
            if (audioData) {
                audioMime = stringValue(body.audioMime).toLowerCase();
                if (!["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/aac"].includes(audioMime) ||
                    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(audioData)) {
                    throw new HttpError(400, "Choose a valid voice note.");
                }
                const audio = Buffer.from(audioData, "base64");
                if (!audio.length || audio.length > 1.5 * 1024 * 1024 || audio.toString("base64") !== audioData) {
                    throw new HttpError(400, "Voice notes must be smaller than 1.5 MB.");
                }
            }
            if (message.length > 2000 || (!message && !audioData) || (message && audioData)) {
                throw new HttpError(400, "Send a text message or one voice note (up to 2,000 characters).");
            }
            const created = database.prepare(`
                INSERT INTO request_messages
                    (request_id, sender_id, message, audio_data, audio_mime, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
            `).run(requestId, user.id, message, audioData || null, audioMime || null, Date.now());
            sendJson(response, 201, { id: Number(created.lastInsertRowid) });
            return;
        }

        const reviewMatch = pathname.match(/^\/api\/requests\/(\d+)\/review$/);
        if (reviewMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "client", response)) return;
            const body = await readJson(request);
            const rating = Number(body.rating);
            if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
                throw new HttpError(400, "Choose a rating from 1 to 5.");
            }
            const feedback = validateText(body.feedback, "Feedback", 2, 500);
            const job = database.prepare(`
                SELECT worker_id, status FROM contact_requests WHERE id = ? AND client_id = ?
            `).get(Number(reviewMatch[1]), user.id);
            if (!job) throw new HttpError(404, "Request not found.");
            if (job.status !== "closed") throw new HttpError(409, "You can rate the worker after the request is complete.");
            try {
                database.prepare(`
                    INSERT INTO worker_reviews (request_id, reviewer_id, worker_id, rating, feedback, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                `).run(Number(reviewMatch[1]), user.id, job.worker_id, rating, feedback, Date.now());
            } catch (error) {
                if (error.code === "ERR_SQLITE_ERROR" &&
                    error.message.includes("UNIQUE constraint failed: worker_reviews.request_id")) {
                    throw new HttpError(409, "You have already rated this worker for this request.");
                }
                throw error;
            }
            sendJson(response, 201, { ok: true });
            return;
        }

        const offerMatch = pathname.match(/^\/api\/requests\/(\d+)\/agreement$/);
        if (offerMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "worker", response)) return;
            if (user.workerProfile.applicationStatus !== "approved") {
                throw new HttpError(403, "Your worker application must be approved before proposing an agreement.");
            }
            const body = await readJson(request);
            const amountGmd = Number(body.amountGmd);
            if (!Number.isSafeInteger(amountGmd) || amountGmd < 1 || amountGmd > 10_000_000) {
                throw new HttpError(400, "Enter an amount between D1 and D10,000,000.");
            }
            const scope = validateText(body.scope, "Job details", 5, 2000);
            const job = database.prepare(`
                SELECT id, client_id FROM contact_requests
                WHERE id = ? AND worker_id = ? AND status = 'accepted'
            `).get(Number(offerMatch[1]), user.id);
            if (!job) throw new HttpError(404, "Accept the client request before proposing an agreement.");
            const existing = database.prepare("SELECT id, status FROM work_agreements WHERE request_id = ?")
                .get(job.id);
            if (existing && existing.status !== "proposed") {
                throw new HttpError(409, "This request already has an agreed or active job.");
            }
            const now = Date.now();
            if (existing) {
                database.prepare(`
                    UPDATE work_agreements SET amount_gmd = ?, scope = ?, updated_at = ? WHERE id = ?
                `).run(amountGmd, scope, now, existing.id);
                sendJson(response, 200, { agreementId: Number(existing.id), status: "proposed" });
                return;
            }
            const created = database.prepare(`
                INSERT INTO work_agreements
                    (request_id, client_id, worker_id, amount_gmd, scope, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?)
            `).run(job.id, job.client_id, user.id, amountGmd, scope, now, now);
            sendJson(response, 201, { agreementId: Number(created.lastInsertRowid), status: "proposed" });
            return;
        }

        const agreementAcceptMatch = pathname.match(/^\/api\/agreements\/(\d+)\/accept$/);
        if (agreementAcceptMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "client", response)) return;
            const updated = database.prepare(`
                UPDATE work_agreements SET status = 'agreed', updated_at = ?
                WHERE id = ? AND client_id = ? AND status = 'proposed'
            `).run(Date.now(), Number(agreementAcceptMatch[1]), user.id);
            if (!Number(updated.changes)) throw new HttpError(404, "Agreement not found or no longer available.");
            sendJson(response, 200, { agreementId: Number(agreementAcceptMatch[1]), status: "agreed" });
            return;
        }

        const paymentSentMatch = pathname.match(/^\/api\/agreements\/(\d+)\/payment-sent$/);
        if (paymentSentMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "client", response)) return;
            const body = await readJson(request);
            const reference = validateText(body.paymentReference, "Worker payment reference", 4, 120);
            const updated = database.prepare(`
                UPDATE work_agreements SET client_payment_reference = ?, updated_at = ?
                WHERE id = ? AND client_id = ? AND status = 'submitted'
                    AND client_payment_reference = ''
            `).run(reference, Date.now(), Number(paymentSentMatch[1]), user.id);
            if (!Number(updated.changes)) {
                throw new HttpError(409, "Payment details cannot be changed for this agreement.");
            }
            sendJson(response, 200, { status: "payment-reported" });
            return;
        }

        const paymentReceivedMatch = pathname.match(/^\/api\/agreements\/(\d+)\/payment-received$/);
        if (paymentReceivedMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "worker", response)) return;
            const updated = database.prepare(`
                UPDATE work_agreements SET worker_payment_confirmed_at = ?, updated_at = ?
                WHERE id = ? AND worker_id = ? AND status = 'submitted'
                    AND client_payment_reference <> '' AND worker_payment_confirmed_at IS NULL
            `).run(Date.now(), Date.now(), Number(paymentReceivedMatch[1]), user.id);
            if (!Number(updated.changes)) {
                throw new HttpError(409, "There is no unconfirmed direct payment for this job.");
            }
            sendJson(response, 200, { status: "payment-confirmed" });
            return;
        }

        const agreementMatch = pathname.match(/^\/api\/agreements\/(\d+)$/);
        if (agreementMatch && request.method === "GET") {
            const user = requireUser(request, response);
            const agreement = database.prepare(`
                SELECT a.*, r.status AS request_status, w.phone AS worker_payment_phone
                FROM work_agreements a
                JOIN contact_requests r ON r.id = a.request_id
                JOIN users w ON w.id = a.worker_id
                WHERE a.id = ?
            `).get(Number(agreementMatch[1]));
            if (!agreement || (user.role !== "admin" &&
                user.id !== agreement.client_id && user.id !== agreement.worker_id)) {
                throw new HttpError(404, "Agreement not found.");
            }
            const evidence = database.prepare(`
                SELECT id, kind, image_mime, caption, created_at FROM work_evidence
                WHERE agreement_id = ? ORDER BY kind
            `).all(agreement.id);
            sendJson(response, 200, {
                agreement: {
                    id: Number(agreement.id),
                    requestId: Number(agreement.request_id),
                    amountGmd: Number(agreement.amount_gmd),
                    scope: agreement.scope,
                    status: agreement.status === "refunded" ? "closed" : agreement.status,
                    disputeReason: agreement.dispute_reason,
                    workerPaymentPhone: user.role === "client" &&
                        ["agreed", "in_progress", "submitted"].includes(agreement.status)
                        ? agreement.worker_payment_phone
                        : null,
                    clientPaymentReference: agreement.client_payment_reference,
                    workerPaymentConfirmed: Boolean(agreement.worker_payment_confirmed_at),
                    evidence: evidence.map(item => ({
                        id: Number(item.id),
                        kind: item.kind,
                        mimeType: item.image_mime,
                        caption: item.caption,
                        imageUrl: `/api/agreements/${agreement.id}/evidence/${item.id}`,
                        createdAt: new Date(item.created_at).toISOString()
                    }))
                }
            });
            return;
        }

        const agreementStartMatch = pathname.match(/^\/api\/agreements\/(\d+)\/start$/);
        if (agreementStartMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "worker", response)) return;
            const updated = database.prepare(`
                UPDATE work_agreements SET status = 'in_progress', updated_at = ?
                WHERE id = ? AND worker_id = ? AND status = 'agreed'
            `).run(Date.now(), Number(agreementStartMatch[1]), user.id);
            if (!Number(updated.changes)) throw new HttpError(409, "The client must agree to the job price before work starts.");
            sendJson(response, 200, { status: "in_progress" });
            return;
        }

        const evidenceImageMatch = pathname.match(/^\/api\/agreements\/(\d+)\/evidence\/(\d+)$/);
        if (evidenceImageMatch && request.method === "GET") {
            const user = requireUser(request, response);
            const item = database.prepare(`
                SELECT e.image_data, e.image_mime, a.client_id, a.worker_id
                FROM work_evidence e JOIN work_agreements a ON a.id = e.agreement_id
                WHERE e.id = ? AND e.agreement_id = ?
            `).get(Number(evidenceImageMatch[2]), Number(evidenceImageMatch[1]));
            if (!item || (user.role !== "admin" &&
                user.id !== item.client_id && user.id !== item.worker_id)) {
                throw new HttpError(404, "Work photo not found.");
            }
            const image = Buffer.from(item.image_data, "base64");
            response.writeHead(200, {
                "Content-Type": item.image_mime,
                "Content-Length": image.length,
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff"
            });
            response.end(image);
            return;
        }

        const evidenceMatch = pathname.match(/^\/api\/agreements\/(\d+)\/evidence$/);
        if (evidenceMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "worker", response)) return;
            const agreement = database.prepare(`
                SELECT id, status FROM work_agreements WHERE id = ? AND worker_id = ?
            `).get(Number(evidenceMatch[1]), user.id);
            if (!agreement) throw new HttpError(404, "Agreement not found.");
            const body = await readJson(request, Math.ceil(MAX_PROFILE_IMAGE_BYTES * 4 / 3) + 4096);
            if (body.kind !== "before" && body.kind !== "after") {
                throw new HttpError(400, "Choose a before-work or after-work photo.");
            }
            if (body.kind === "before" && agreement.status !== "in_progress") {
                throw new HttpError(409, "Start the agreed job before uploading the before-work photo.");
            }
            if (body.kind === "after" && agreement.status !== "in_progress") {
                throw new HttpError(409, "Start the agreed job before submitting after-work photos.");
            }
            if (body.kind === "after" && !database.prepare(`
                SELECT 1 FROM work_evidence WHERE agreement_id = ? AND kind = 'before'
            `).get(agreement.id)) {
                throw new HttpError(409, "Upload the before-work photo before the after-work photo.");
            }
            const image = await normalizeImage(body.image);
            const now = Date.now();
            database.prepare(`
                INSERT INTO work_evidence (agreement_id, worker_id, kind, image_data, image_mime, caption, created_at)
                VALUES (?, ?, ?, ?, 'image/jpeg', ?, ?)
                ON CONFLICT(agreement_id, kind) DO UPDATE SET
                    image_data = excluded.image_data, image_mime = excluded.image_mime,
                    caption = excluded.caption, created_at = excluded.created_at
            `).run(agreement.id, user.id, body.kind, image.toString("base64"),
                stringValue(body.caption).slice(0, 300), now);
            if (body.kind === "after") {
                database.prepare(`
                    UPDATE work_agreements SET status = 'submitted', updated_at = ?
                    WHERE id = ? AND status = 'in_progress'
                `).run(now, agreement.id);
            }
            sendJson(response, 201, { kind: body.kind });
            return;
        }

        const agreementApproveMatch = pathname.match(/^\/api\/agreements\/(\d+)\/approve$/);
        if (agreementApproveMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "client", response)) return;
            const agreement = database.prepare(`
                SELECT id, client_payment_reference, worker_payment_confirmed_at
                FROM work_agreements
                WHERE id = ? AND client_id = ? AND status = 'submitted'
            `).get(Number(agreementApproveMatch[1]), user.id);
            if (!agreement) throw new HttpError(409, "The completed job and after-work photo must be submitted before approval.");
            if (!agreement.client_payment_reference || !agreement.worker_payment_confirmed_at) {
                throw new HttpError(409, "Wait for the worker to confirm they received your direct payment.");
            }
            releaseAgreement(agreement.id, "submitted");
            sendJson(response, 200, { status: "released" });
            return;
        }

        const agreementDisputeMatch = pathname.match(/^\/api\/agreements\/(\d+)\/dispute$/);
        if (agreementDisputeMatch && request.method === "POST") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "client", response)) return;
            const body = await readJson(request);
            const reason = validateText(body.reason, "Issue description", 5, 1000);
            const updated = database.prepare(`
                UPDATE work_agreements SET status = 'disputed', dispute_reason = ?, updated_at = ?
                WHERE id = ? AND client_id = ? AND status IN ('in_progress', 'submitted')
            `).run(reason, Date.now(), Number(agreementDisputeMatch[1]), user.id);
            if (!Number(updated.changes)) throw new HttpError(409, "This agreement is not available for a dispute.");
            sendJson(response, 200, { status: "disputed" });
            return;
        }

        if (pathname === "/api/admin/agreements" && request.method === "GET") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "admin", response)) return;
            const agreements = database.prepare(`
                SELECT a.id, a.request_id, a.client_id, a.worker_id, a.amount_gmd, a.status,
                       a.dispute_reason, a.client_payment_reference,
                       a.worker_payment_confirmed_at, a.created_at,
                       c.name AS client_name, w.name AS worker_name
                FROM work_agreements a
                JOIN users c ON c.id = a.client_id JOIN users w ON w.id = a.worker_id
                ORDER BY CASE a.status WHEN 'disputed' THEN 0 ELSE 1 END, a.updated_at DESC
            `).all().map(item => ({
                id: Number(item.id),
                requestId: Number(item.request_id),
                clientName: item.client_name,
                workerName: item.worker_name,
                amountGmd: Number(item.amount_gmd),
                status: item.status === "refunded" ? "closed" : item.status,
                disputeReason: item.dispute_reason,
                clientPaymentReference: item.client_payment_reference,
                workerPaymentConfirmed: Boolean(item.worker_payment_confirmed_at),
                createdAt: new Date(item.created_at).toISOString()
            }));
            sendJson(response, 200, { agreements });
            return;
        }

        const adminAgreementMatch = pathname.match(/^\/api\/admin\/agreements\/(\d+)$/);
        if (adminAgreementMatch && request.method === "PATCH") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "admin", response)) return;
            const body = await readJson(request);
            const agreementId = Number(adminAgreementMatch[1]);
            if (body.resolution === "release") {
                releaseAgreement(agreementId, "disputed");
                sendJson(response, 200, { status: "released" });
                return;
            }
            if (body.resolution === "close") {
                const updated = database.prepare(`
                    UPDATE work_agreements
                    SET status = 'refunded', commission_gmd = 0, worker_credit_gmd = 0,
                        fee_status = 'waived', fee_wave_checkout_id = NULL,
                        fee_wave_launch_url = NULL, updated_at = ?
                    WHERE id = ? AND status = 'disputed'
                `).run(Date.now(), agreementId);
                if (!Number(updated.changes)) throw new HttpError(409, "This disputed agreement is no longer available.");
                database.prepare(`
                    UPDATE contact_requests SET status = 'closed'
                    WHERE id = (SELECT request_id FROM work_agreements WHERE id = ?)
                `).run(agreementId);
                sendJson(response, 200, { status: "closed" });
                return;
            }
            throw new HttpError(400, "Choose a complete-job or close-dispute resolution.");
        }

        const requestMatch = pathname.match(/^\/api\/requests\/(\d+)$/);
        if (requestMatch && request.method === "PATCH") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "worker", response)) return;
            if (user.workerProfile.applicationStatus !== "approved") {
                sendJson(response, 403, { error: "Your worker application must be approved before managing requests." });
                return;
            }
            const body = await readJson(request);
            if (body.status !== "accepted" && body.status !== "closed") {
                throw new HttpError(400, "Status must be accepted or closed.");
            }
            if (body.status === "closed") {
                const agreement = database.prepare(`
                    SELECT status FROM work_agreements WHERE request_id = ?
                `).get(Number(requestMatch[1]));
                if (agreement && agreement.status !== "released" && agreement.status !== "refunded") {
                    throw new HttpError(409, "Resolve the active job agreement before closing this request.");
                }
            }
            const result = database.prepare(`
                UPDATE contact_requests SET status = ?
                WHERE id = ? AND worker_id = ?
            `).run(body.status, Number(requestMatch[1]), user.id);
            if (Number(result.changes) === 0) throw new HttpError(404, "Request not found.");
            sendJson(response, 200, { id: Number(requestMatch[1]), status: body.status });
            return;
        }

        if (pathname === "/api/worker-profile" && request.method === "PUT") {
            const user = requireUser(request, response);
            if (!user || !requireRole(user, "worker", response)) return;
            const body = await readJson(request);
            const name = validateText(body.name, "Name", 2, 80);
            const skill = validateText(body.skill, "Skill", 2, 80);
            const location = validateText(body.location, "Location", 2, 120);
            const description = stringValue(body.description).slice(0, 500);
            const price = stringValue(body.price).slice(0, 80);
            database.exec("BEGIN");
            try {
                database.prepare("UPDATE users SET name = ? WHERE id = ?").run(name, user.id);
                database.prepare(`
                    UPDATE worker_profiles
                    SET skill = ?, location = ?, description = ?, price = ?,
                        application_status = CASE
                            WHEN application_status = 'approved' THEN 'approved'
                            ELSE 'pending'
                        END,
                        review_note = CASE
                            WHEN application_status = 'approved' THEN review_note
                            ELSE ''
                        END,
                        reviewed_at = CASE
                            WHEN application_status = 'approved' THEN reviewed_at
                            ELSE NULL
                        END
                    WHERE user_id = ?
                `).run(skill, location, description, price, user.id);
                database.exec("COMMIT");
            } catch (error) {
                database.exec("ROLLBACK");
                throw error;
            }
            const updated = database.prepare(`
                SELECT u.id, u.name, u.phone, u.role, u.avatar_data,
                       p.skill, p.location, p.description, p.price,
                       p.application_status, p.review_note,
                       a.admin_level
                FROM users u
                JOIN worker_profiles p ON p.user_id = u.id
                LEFT JOIN admins a ON a.user_id = u.id
                WHERE u.id = ?
            `).get(user.id);
            sendJson(response, 200, { user: safeUser(updated) });
            return;
        }

        sendJson(response, 404, { error: "API endpoint not found." });
    }

    const server = http.createServer(async (request, response) => {
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Referrer-Policy", "same-origin");
        response.setHeader("X-Frame-Options", "DENY");

        try {
            const url = new URL(request.url, "http://localhost");
            if (url.pathname.startsWith("/api/")) {
                response.setHeader("Cache-Control", "no-store");
                await handleApi(request, response, url);
                return;
            }
            await serveStatic(request, response, url.pathname, url);
        } catch (error) {
            if (response.headersSent) {
                response.destroy(error);
                return;
            }
            if (error instanceof HttpError || error instanceof InvalidImageError) {
                sendJson(response, error.status, { error: error.message });
                return;
            }
            console.error(error);
            sendJson(response, 500, { error: "An unexpected server error occurred." });
        }
    });

    async function serveStatic(request, response, pathname, url) {
        if (request.method !== "GET" && request.method !== "HEAD") {
            sendJson(response, 405, { error: "Method not allowed." });
            return;
        }
        const isPortfolioDemoRoute = pathname === "/portfolio-demo";
        if (isPortfolioDemoRoute) {
            const token = url.searchParams.get("key") || "";
            const tokenHash = /^[A-Za-z0-9_-]{43}$/.test(token)
                ? crypto.createHash("sha256").update(token).digest("hex")
                : "";
            const activeLink = tokenHash && database.prepare(`
                SELECT 1 FROM portfolio_demo_links WHERE token_hash = ? AND revoked_at IS NULL
            `).get(tokenHash);
            if (!activeLink) {
                response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
                response.end(request.method === "HEAD" ? undefined : "This demo link is invalid or has been revoked.");
                return;
            }
            pathname = "/Pages/demo.html";
            response.setHeader("Referrer-Policy", "no-referrer");
        }
        if (pathname === "/Pages/profile.html") {
            const user = loadUser(request);
            if (!user || (user.role !== "worker" && user.role !== "client")) {
                response.writeHead(302, { Location: "/index.html", "Cache-Control": "no-store" });
                response.end();
                return;
            }
        }
        if (pathname === "/Pages/admin.html") {
            const user = loadUser(request);
            if (!user || user.role !== "admin") {
                response.writeHead(302, { Location: "/index.html", "Cache-Control": "no-store" });
                response.end();
                return;
            }
            response.setHeader("Cache-Control", "no-store");
        }

        let decodedPath;
        try {
            decodedPath = decodeURIComponent(pathname);
        } catch {
            sendJson(response, 400, { error: "Invalid URL." });
            return;
        }
        if (decodedPath === "/Pages/demo.html" && !isPortfolioDemoRoute) {
            response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
            response.end(request.method === "HEAD" ? undefined : "This demo is only available through an active share link.");
            return;
        }
        if (decodedPath.includes("\\") || decodedPath.split("/").some(part => part === "." || part === "..")) {
            sendJson(response, 404, { error: "Page not found." });
            return;
        }

        const relativePath = decodedPath === "/beta-app" || decodedPath === "/beta-app/"
            ? "beta-app/index.html"
            : decodedPath === "/" || decodedPath === "/index.html"
            ? "index.html"
            : decodedPath.slice(1);
        const allowedRoots = ["Pages", "beta-app", "colors", "images", "javascript", "video"];
        const rootName = relativePath.split("/")[0];
        if (relativePath !== "index.html" && !allowedRoots.includes(rootName)) {
            sendJson(response, 404, { error: "Page not found." });
            return;
        }
        const filePath = path.resolve(ROOT, relativePath);
        if (!filePath.startsWith(`${ROOT}${path.sep}`) && filePath !== path.join(ROOT, "index.html")) {
            sendJson(response, 404, { error: "Page not found." });
            return;
        }
        let file;
        try {
            file = await fs.promises.readFile(filePath);
        } catch (error) {
            if (error.code === "ENOENT" || error.code === "EISDIR") {
                sendJson(response, 404, { error: "Page not found." });
                return;
            }
            throw error;
        }
        const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
        response.writeHead(200, {
            "Content-Type": contentType,
            "Content-Length": file.length,
            "Cache-Control": pathname === "/Pages/admin.html" || isPortfolioDemoRoute ? "no-store" : "no-cache",
            ...(pathname === "/beta-app/sw.js" ? { "Service-Worker-Allowed": "/" } : {})
        });
        response.end(request.method === "HEAD" ? undefined : file);
    }

    server.on("close", () => database.close());
    server.database = database;
    return server;
}

if (require.main === module) {
    const server = createAppServer();
    const port = Number(process.env.PORT || 3000);
    server.listen(port, () => {
        console.log(`GamSkills is running at http://localhost:${port}`);
    });
}

module.exports = { createAppServer };
