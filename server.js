"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { promisify } = require("node:util");
const { DatabaseSync } = require("node:sqlite");
const sharp = require("sharp");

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
        CREATE TABLE IF NOT EXISTS contact_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            client_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            worker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            message TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'new'
                CHECK (status IN ('new', 'accepted', 'closed')),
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

    async function handleApi(request, response, url) {
        const { pathname, searchParams } = url;

        if (pathname === "/api/health" && request.method === "GET") {
            sendJson(response, 200, { status: "ok" });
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
            if (typeof body.image !== "string" ||
                !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.image)) {
                throw new HttpError(400, "Choose a valid JPEG, PNG, or WebP photo.");
            }
            const inputImage = Buffer.from(body.image, "base64");
            if (inputImage.length === 0 || inputImage.length > MAX_PROFILE_IMAGE_BYTES ||
                inputImage.toString("base64") !== body.image) {
                throw new HttpError(400, "Photo must be smaller than 4 MB.");
            }
            const isJpeg = inputImage[0] === 0xff && inputImage[1] === 0xd8 && inputImage[2] === 0xff;
            const isPng = inputImage.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
            const isWebp = inputImage.toString("ascii", 0, 4) === "RIFF" &&
                inputImage.toString("ascii", 8, 12) === "WEBP";
            if (!isJpeg && !isPng && !isWebp) {
                throw new HttpError(400, "Only JPEG, PNG, or WebP photos are supported.");
            }
            let normalizedImage;
            try {
                normalizedImage = await sharp(inputImage, { limitInputPixels: 20_000_000 })
                    .rotate()
                    .resize({ width: 512, height: 512, fit: "inside", withoutEnlargement: true })
                    .jpeg({ quality: 85 })
                    .toBuffer();
            } catch {
                throw new HttpError(400, "This image could not be processed. Choose a valid JPEG, PNG, or WebP photo.");
            }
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

        if (pathname === "/api/session" && request.method === "GET") {
            database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
            const user = loadUser(request);
            sendJson(response, 200, { user });
            return;
        }

        if (pathname === "/api/auth/register" && request.method === "POST") {
            const body = await readJson(request);
            const role = body.role;
            if (role !== "client" && role !== "worker") {
                throw new HttpError(400, "Choose client or worker account type.");
            }
            const name = validateText(body.name, "Name", 2, 80);
            const phone = validatePhone(body.phone);
            const password = validateText(body.password, "Password", 8, 128);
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
                    INSERT INTO users (name, phone, password_salt, password_hash, role, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                `).run(name, phone, salt, passwordHash, role, Date.now());
                userId = Number(result.lastInsertRowid);
                if (profile) {
                    database.prepare(`
                        INSERT INTO worker_profiles
                            (user_id, skill, location, description, price, application_status)
                        VALUES (?, ?, ?, ?, ?, 'pending')
                    `).run(userId, profile.skill, profile.location, profile.description, profile.price);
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
                avatarUrl: worker.has_avatar ? `/api/users/${worker.id}/avatar` : null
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
                           p.skill, p.location
                    FROM contact_requests r
                    JOIN users c ON c.id = r.client_id
                    JOIN worker_profiles p ON p.user_id = r.worker_id
                    WHERE r.worker_id = ?
                    ORDER BY r.created_at DESC
                `).all(user.id)
                : database.prepare(`
                    SELECT r.id, r.message, r.status, r.created_at,
                           w.name AS contact_name, NULL AS contact_phone,
                           w.id AS contact_id,
                           (w.avatar_data IS NOT NULL) AS contact_has_avatar,
                           p.skill, p.location
                    FROM contact_requests r
                    JOIN users w ON w.id = r.worker_id
                    JOIN worker_profiles p ON p.user_id = r.worker_id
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
                    contactAvatarUrl: row.contact_has_avatar
                        ? `/api/users/${row.contact_id}/avatar`
                        : null,
                    skill: row.skill,
                    location: row.location
                }))
            });
            return;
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
            await serveStatic(request, response, url.pathname);
        } catch (error) {
            if (response.headersSent) {
                response.destroy(error);
                return;
            }
            if (error instanceof HttpError) {
                sendJson(response, error.status, { error: error.message });
                return;
            }
            console.error(error);
            sendJson(response, 500, { error: "An unexpected server error occurred." });
        }
    });

    async function serveStatic(request, response, pathname) {
        if (request.method !== "GET" && request.method !== "HEAD") {
            sendJson(response, 405, { error: "Method not allowed." });
            return;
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
        if (decodedPath.includes("\\") || decodedPath.split("/").some(part => part === "." || part === "..")) {
            sendJson(response, 404, { error: "Page not found." });
            return;
        }

        const relativePath = decodedPath === "/" || decodedPath === "/index.html"
            ? "index.html"
            : decodedPath.slice(1);
        const allowedRoots = ["Pages", "colors", "images", "javascript", "video"];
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
            "Cache-Control": pathname === "/Pages/admin.html" ? "no-store" : "no-cache"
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
