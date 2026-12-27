"use strict";

const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { createClient } = require("@supabase/supabase-js");
const sharp = require("sharp");

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE = "gamskills_session";
const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_PROFILE_IMAGE_BYTES = 4 * 1024 * 1024;

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

let supabase;

function database() {
    if (supabase) return supabase;
    const url = process.env.SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !serviceRoleKey) {
        throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured.");
    }
    supabase = createClient(url, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false }
    });
    return supabase;
}

async function resultOf(query) {
    const { data, error } = await query;
    if (error) throw error;
    return data;
}

function json(statusCode, value, headers = {}) {
    return {
        statusCode,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "same-origin",
            ...headers
        },
        body: JSON.stringify(value)
    };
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
        id: Number(user.id),
        name: user.name,
        phone: user.phone,
        role: user.role,
        adminLevel: user.role === "admin" ? user.admin_level : null,
        avatarUrl: user.has_avatar || user.avatar_data
            ? `/api/users/${user.id}/avatar`
            : null,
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

function readCookie(event, name) {
    const headers = Object.fromEntries(
        Object.entries(event.headers || {}).map(([key, value]) => [key.toLowerCase(), value])
    );
    const cookieHeader = headers.cookie || "";
    for (const part of cookieHeader.split(";")) {
        const separator = part.indexOf("=");
        if (separator >= 0 && part.slice(0, separator).trim() === name) {
            return part.slice(separator + 1).trim();
        }
    }
    return "";
}

function sessionCookie(token, maxAge = SESSION_DURATION_MS / 1000) {
    const secure = process.env.NODE_ENV === "production" || Boolean(process.env.NETLIFY);
    return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function clearSessionCookie() {
    return sessionCookie("", 0);
}

async function getUserById(userId) {
    const db = database();
    const account = await resultOf(db.from("users")
        .select("id,name,phone,role,has_avatar")
        .eq("id", userId)
        .maybeSingle());
    if (!account) return null;

    const [profile, admin] = await Promise.all([
        resultOf(db.from("worker_profiles")
            .select("skill,location,description,price,application_status,review_note")
            .eq("user_id", userId)
            .maybeSingle()),
        resultOf(db.from("admins")
            .select("admin_level")
            .eq("user_id", userId)
            .maybeSingle())
    ]);
    const isAdmin = Boolean(admin);
    return {
        ...account,
        role: isAdmin ? "admin" : account.role,
        admin_level: admin?.admin_level || null,
        ...(profile || {})
    };
}

async function loadUser(event) {
    const token = readCookie(event, SESSION_COOKIE);
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const session = await resultOf(database().from("sessions")
        .select("user_id")
        .eq("token_hash", tokenHash)
        .gt("expires_at", Date.now())
        .maybeSingle());
    return session ? getUserById(session.user_id) : null;
}

async function requireUser(event) {
    const user = await loadUser(event);
    if (!user) throw new HttpError(401, "Sign in to continue.");
    return user;
}

function requireRole(user, role) {
    if (user.role !== role) {
        throw new HttpError(403, `This action is only available to ${role}s.`);
    }
}

function requireAdminLevel(user, level) {
    if (user.role !== "admin" || user.admin_level !== level) {
        throw new HttpError(403, "This action requires owner administrator access.");
    }
}

async function parseBody(event, maxBytes = MAX_BODY_BYTES) {
    const headers = Object.fromEntries(
        Object.entries(event.headers || {}).map(([key, value]) => [key.toLowerCase(), value])
    );
    if (!(headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
        throw new HttpError(415, "Send request data as JSON.");
    }
    if (typeof event.body !== "string") {
        throw new HttpError(400, "The request body must be a JSON object.");
    }
    const raw = event.isBase64Encoded
        ? Buffer.from(event.body, "base64")
        : Buffer.from(event.body, "utf8");
    if (raw.length > maxBytes) throw new HttpError(413, "The request is too large.");
    let body;
    try {
        body = JSON.parse(raw.toString("utf8"));
    } catch {
        throw new HttpError(400, "The request body contains invalid JSON.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new HttpError(400, "The request body must be a JSON object.");
    }
    return body;
}

function duplicatePhone(error) {
    if (error && error.code === "23505") {
        throw new HttpError(409, "An account with this phone number already exists.");
    }
}

async function createSession(userId) {
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const expiresAt = Date.now() + SESSION_DURATION_MS;
    await resultOf(database().from("sessions").insert({
        token_hash: tokenHash,
        user_id: userId,
        expires_at: expiresAt
    }));
    const user = await getUserById(userId);
    return { user: safeUser(user), cookie: sessionCookie(token) };
}

function errorResponse(error) {
    if (error instanceof HttpError) return json(error.status, { error: error.message });
    if (error && error.code === "23505") {
        return json(409, { error: "An account with this phone number already exists." });
    }
    console.error("GamSkills API request failed:", error?.message || "Unknown error");
    return json(500, { error: "An unexpected server error occurred." });
}

async function handleApi(event, pathname, searchParams) {
    const method = event.httpMethod || event.requestContext?.http?.method || "GET";

    if (pathname === "/api/health" && method === "GET") {
        return json(200, { status: "ok" });
    }

    const db = database();
    const avatarMatch = pathname.match(/^\/api\/users\/(\d+)\/avatar$/);
    if (avatarMatch && method === "GET") {
        const userId = Number(avatarMatch[1]);
        const target = await resultOf(db.from("users")
            .select("id,role,avatar_data,avatar_mime")
            .eq("id", userId)
            .maybeSingle());
        if (!target || !target.avatar_data) {
            throw new HttpError(404, "Profile photo not found.");
        }
        const profile = await resultOf(db.from("worker_profiles")
            .select("application_status")
            .eq("user_id", userId)
            .maybeSingle());
        const viewer = await loadUser(event);
        const isPublishedWorker = target.role === "worker" && profile?.application_status === "approved";
        let isRequestContact = false;
        if (viewer?.role === "worker" && target.role === "client") {
            const request = await resultOf(db.from("contact_requests")
                .select("id")
                .eq("client_id", userId)
                .eq("worker_id", viewer.id)
                .limit(1)
                .maybeSingle());
            isRequestContact = Boolean(request);
        }
        if (!isPublishedWorker && viewer?.id !== userId &&
            viewer?.role !== "admin" && !isRequestContact) {
            throw new HttpError(404, "Profile photo not found.");
        }
        const image = Buffer.from(target.avatar_data, "base64");
        return {
            statusCode: 200,
            headers: {
                "Content-Type": target.avatar_mime || "image/jpeg",
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff"
            },
            body: image.toString("base64"),
            isBase64Encoded: true
        };
    }

    if (pathname === "/api/profile-picture" && method === "POST") {
        const user = await requireUser(event);
        if (user.role !== "worker" && user.role !== "client") {
            throw new HttpError(403, "Administrators cannot upload profile photos.");
        }
        const body = await parseBody(event, Math.ceil(MAX_PROFILE_IMAGE_BYTES * 4 / 3) + 4096);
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
        await resultOf(db.from("users").update({
            avatar_data: normalizedImage.toString("base64"),
            avatar_mime: "image/jpeg",
            has_avatar: true
        }).eq("id", user.id));
        return json(200, { avatarUrl: `/api/users/${user.id}/avatar`, mimeType: "image/jpeg" });
    }

    if (pathname === "/api/profile-picture" && method === "DELETE") {
        const user = await requireUser(event);
        if (user.role !== "worker" && user.role !== "client") {
            throw new HttpError(403, "Administrators cannot manage profile photos.");
        }
        await resultOf(db.from("users").update({
            avatar_data: null,
            avatar_mime: null,
            has_avatar: false
        }).eq("id", user.id));
        return json(200, { ok: true });
    }

    if (pathname === "/api/session" && method === "GET") {
        await resultOf(db.from("sessions").delete().lte("expires_at", Date.now()));
        const user = await loadUser(event);
        return json(200, { user: user ? safeUser(user) : null });
    }

    if (pathname === "/api/auth/register" && method === "POST") {
        const body = await parseBody(event);
        if (body.role !== "client" && body.role !== "worker") {
            throw new HttpError(400, "Choose client or worker account type.");
        }
        const name = validateText(body.name, "Name", 2, 80);
        const phone = validatePhone(body.phone);
        const password = validateText(body.password, "Password", 8, 128);
        const profile = body.role === "worker" ? {
            skill: validateText(body.skill, "Skill", 2, 80),
            location: validateText(body.location, "Location", 2, 120),
            description: stringValue(body.description).slice(0, 500),
            price: stringValue(body.price).slice(0, 80)
        } : { skill: null, location: null, description: "", price: "" };
        const salt = crypto.randomBytes(16).toString("hex");
        const passwordHash = (await scrypt(password, salt, 64)).toString("hex");
        let userId;
        try {
            userId = await resultOf(db.rpc("register_gamskills_user", {
                p_name: name,
                p_phone: phone,
                p_password_salt: salt,
                p_password_hash: passwordHash,
                p_role: body.role,
                p_created_at: Date.now(),
                p_skill: profile.skill,
                p_location: profile.location,
                p_description: profile.description,
                p_price: profile.price
            }));
        } catch (error) {
            duplicatePhone(error);
            throw error;
        }
        const session = await createSession(userId);
        return json(201, { user: session.user }, { "Set-Cookie": session.cookie });
    }

    if (pathname === "/api/auth/login" && method === "POST") {
        const body = await parseBody(event);
        const phone = validatePhone(body.phone);
        const password = validateText(body.password, "Password", 1, 128);
        const account = await resultOf(db.from("users")
            .select("id,password_salt,password_hash")
            .eq("phone", phone)
            .maybeSingle());
        if (!account) throw new HttpError(401, "Phone number or password is incorrect.");
        const candidateHash = await scrypt(password, account.password_salt, 64);
        const storedHash = Buffer.from(account.password_hash, "hex");
        if (candidateHash.length !== storedHash.length ||
            !crypto.timingSafeEqual(candidateHash, storedHash)) {
            throw new HttpError(401, "Phone number or password is incorrect.");
        }
        const session = await createSession(account.id);
        return json(200, { user: session.user }, { "Set-Cookie": session.cookie });
    }

    if (pathname === "/api/auth/password-reset" && method === "POST") {
        const body = await parseBody(event);
        const phone = validatePhone(body.phone);
        const code = stringValue(body.code);
        const newPassword = validateText(body.newPassword, "New password", 12, 128);
        if (!/^\d{8}$/.test(code)) {
            throw new HttpError(400, "The recovery code is invalid or expired.");
        }
        const account = await resultOf(db.from("users")
            .select("id")
            .eq("phone", phone)
            .maybeSingle());
        if (!account) throw new HttpError(400, "The recovery code is invalid or expired.");
        const reset = await resultOf(db.from("password_resets")
            .select("id,code_salt,code_hash")
            .eq("user_id", account.id)
            .gt("expires_at", Date.now())
            .lt("attempts", 5)
            .order("id", { ascending: false })
            .limit(1)
            .maybeSingle());
        if (!reset) throw new HttpError(400, "The recovery code is invalid or expired.");
        const attempts = await resultOf(db.rpc("increment_gamskills_reset_attempt", {
            p_reset_id: reset.id,
            p_now: Date.now()
        }));
        if (!attempts) throw new HttpError(400, "The recovery code is invalid or expired.");
        const submittedCodeHash = await scrypt(code, reset.code_salt, 64);
        const storedCodeHash = Buffer.from(reset.code_hash, "hex");
        if (submittedCodeHash.length !== storedCodeHash.length ||
            !crypto.timingSafeEqual(submittedCodeHash, storedCodeHash)) {
            throw new HttpError(400, "The recovery code is invalid or expired.");
        }
        const salt = crypto.randomBytes(16).toString("hex");
        const passwordHash = (await scrypt(newPassword, salt, 64)).toString("hex");
        const completed = await resultOf(db.rpc("complete_gamskills_password_reset", {
            p_reset_id: reset.id,
            p_now: Date.now(),
            p_password_salt: salt,
            p_password_hash: passwordHash
        }));
        if (!completed) throw new HttpError(400, "The recovery code is invalid or expired.");
        return json(200, { ok: true }, { "Set-Cookie": clearSessionCookie() });
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
        const token = readCookie(event, SESSION_COOKIE);
        if (/^[a-f0-9]{64}$/.test(token)) {
            const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
            await resultOf(db.from("sessions").delete().eq("token_hash", tokenHash));
        }
        return json(200, { ok: true }, { "Set-Cookie": clearSessionCookie() });
    }

    if (pathname === "/api/customer-care" && method === "POST") {
        const body = await parseBody(event);
        const name = validateText(body.name, "Name", 2, 80);
        const phone = validatePhone(body.phone);
        if (!["support", "missing_service", "feedback"].includes(body.category)) {
            throw new HttpError(400, "Choose a valid customer care request type.");
        }
        const skillValue = stringValue(body.skill);
        const locationValue = stringValue(body.location);
        const skill = skillValue ? validateText(skillValue, "Skill", 2, 80) : null;
        const location = locationValue ? validateText(locationValue, "Location", 2, 120) : null;
        if (body.category === "missing_service" && !skill && !location) {
            throw new HttpError(400, "Enter a missing skill, a location, or both.");
        }
        const message = validateText(body.message, "Message", 5, 2000);
        const submission = await resultOf(db.from("customer_care_submissions").insert({
            name,
            phone,
            category: body.category,
            skill,
            location,
            message,
            created_at: Date.now()
        }).select("id").single());
        return json(201, { id: submission.id, status: "new" });
    }

    if (pathname === "/api/workers" && method === "GET") {
        const skill = stringValue(searchParams.get("skill"));
        const location = stringValue(searchParams.get("location"));
        let query = db.from("worker_profiles")
            .select("user_id,skill,location,description,price")
            .eq("application_status", "approved");
        if (skill) query = query.ilike("skill", `%${skill}%`);
        if (location) query = query.ilike("location", `%${location}%`);
        const profiles = await resultOf(query.limit(100));
        const ids = profiles.map(profile => profile.user_id);
        const users = ids.length
            ? await resultOf(db.from("users").select("id,name,has_avatar").in("id", ids))
            : [];
        const usersById = new Map(users.map(user => [Number(user.id), user]));
        const workers = profiles.map(profile => {
            const user = usersById.get(Number(profile.user_id));
            return {
                id: Number(profile.user_id),
                name: user?.name,
                skill: profile.skill,
                location: profile.location,
                description: profile.description,
                price: profile.price,
                avatarUrl: user?.has_avatar ? `/api/users/${profile.user_id}/avatar` : null
            };
        }).sort((left, right) => left.name.localeCompare(right.name));
        return json(200, { workers });
    }

    if (pathname === "/api/admin/applications" && method === "GET") {
        const user = await requireUser(event);
        requireRole(user, "admin");
        const profiles = await resultOf(db.from("worker_profiles")
            .select("user_id,skill,location,description,price,application_status,review_note")
            .in("application_status", ["pending", "rejected"])
            .order("application_status")
            .order("user_id"));
        const ids = profiles.map(profile => profile.user_id);
        const users = ids.length
            ? await resultOf(db.from("users").select("id,name,phone,created_at,has_avatar").in("id", ids))
            : [];
        const usersById = new Map(users.map(account => [Number(account.id), account]));
        const applications = profiles.map(profile => {
            const account = usersById.get(Number(profile.user_id));
            return {
                id: Number(profile.user_id),
                name: account?.name,
                phone: account?.phone,
                createdAt: new Date(Number(account?.created_at)).toISOString(),
                skill: profile.skill,
                location: profile.location,
                description: profile.description,
                price: profile.price,
                status: profile.application_status,
                reviewNote: profile.review_note,
                avatarUrl: account?.has_avatar ? `/api/users/${profile.user_id}/avatar` : null
            };
        }).sort((left, right) => {
            const rank = status => status === "pending" ? 0 : 1;
            return rank(left.status) - rank(right.status) ||
                left.createdAt.localeCompare(right.createdAt);
        });
        return json(200, { applications });
    }

    if (pathname === "/api/admin/customer-care" && method === "GET") {
        const user = await requireUser(event);
        requireRole(user, "admin");
        const rows = await resultOf(db.from("customer_care_submissions")
            .select("id,name,phone,category,skill,location,message,status,created_at,reviewed_at")
            .order("created_at", { ascending: false }));
        const submissions = rows.map(row => ({
            ...row,
            id: Number(row.id),
            createdAt: new Date(Number(row.created_at)).toISOString(),
            reviewedAt: row.reviewed_at ? new Date(Number(row.reviewed_at)).toISOString() : null
        })).sort((left, right) =>
            (left.status === "new" ? 0 : 1) - (right.status === "new" ? 0 : 1) ||
            right.createdAt.localeCompare(left.createdAt));
        return json(200, { submissions });
    }

    const customerCareMatch = pathname.match(/^\/api\/admin\/customer-care\/(\d+)$/);
    if (customerCareMatch && method === "PATCH") {
        const user = await requireUser(event);
        requireRole(user, "admin");
        const body = await parseBody(event);
        if (body.status !== "reviewed") {
            throw new HttpError(400, "Customer care status must be reviewed.");
        }
        const changed = await resultOf(db.from("customer_care_submissions")
            .update({ status: "reviewed", reviewed_at: Date.now(), reviewed_by: user.id })
            .eq("id", Number(customerCareMatch[1]))
            .select("id"));
        if (!changed.length) throw new HttpError(404, "Customer care submission not found.");
        return json(200, { id: Number(customerCareMatch[1]), status: "reviewed" });
    }

    if (pathname === "/api/admin/admins" && method === "GET") {
        const user = await requireUser(event);
        requireAdminLevel(user, "owner");
        const admins = await resultOf(db.from("admins").select("user_id,admin_level,created_at"));
        const ids = admins.map(admin => admin.user_id);
        const users = ids.length
            ? await resultOf(db.from("users").select("id,name,phone").in("id", ids))
            : [];
        const usersById = new Map(users.map(account => [Number(account.id), account]));
        const responseAdmins = admins.map(admin => ({
            id: Number(admin.user_id),
            name: usersById.get(Number(admin.user_id))?.name,
            phone: usersById.get(Number(admin.user_id))?.phone,
            level: admin.admin_level,
            createdAt: new Date(Number(admin.created_at)).toISOString()
        })).sort((left, right) =>
            (left.level === "owner" ? 0 : 1) - (right.level === "owner" ? 0 : 1) ||
            left.name.localeCompare(right.name));
        return json(200, { admins: responseAdmins });
    }

    if (pathname === "/api/admin/password-resets" && method === "POST") {
        const user = await requireUser(event);
        requireAdminLevel(user, "owner");
        const body = await parseBody(event);
        const phone = validatePhone(body.phone);
        const account = await resultOf(db.from("users")
            .select("id")
            .eq("phone", phone)
            .maybeSingle());
        if (!account) throw new HttpError(404, "No account uses that phone number.");
        const recoveryCode = crypto.randomInt(0, 100_000_000).toString().padStart(8, "0");
        const codeSalt = crypto.randomBytes(16).toString("hex");
        const codeHash = (await scrypt(recoveryCode, codeSalt, 64)).toString("hex");
        const expiresAt = Date.now() + 15 * 60 * 1000;
        await resultOf(db.rpc("issue_gamskills_password_reset", {
            p_user_id: account.id,
            p_code_salt: codeSalt,
            p_code_hash: codeHash,
            p_expires_at: expiresAt,
            p_created_by: user.id
        }));
        return json(201, {
            recoveryCode,
            expiresAt: new Date(expiresAt).toISOString()
        });
    }

    if (pathname === "/api/admin/admins" && method === "POST") {
        const user = await requireUser(event);
        requireAdminLevel(user, "owner");
        const body = await parseBody(event);
        const name = validateText(body.name, "Name", 2, 80);
        const phone = validatePhone(body.phone);
        const password = validateText(body.password, "Admin password", 12, 128);
        const salt = crypto.randomBytes(16).toString("hex");
        const passwordHash = (await scrypt(password, salt, 64)).toString("hex");
        let id;
        try {
            id = await resultOf(db.rpc("create_gamskills_admin", {
                p_name: name,
                p_phone: phone,
                p_password_salt: salt,
                p_password_hash: passwordHash,
                p_created_at: Date.now()
            }));
        } catch (error) {
            duplicatePhone(error);
            throw error;
        }
        return json(201, { id: Number(id), name, phone, level: "moderator" });
    }

    const adminMatch = pathname.match(/^\/api\/admin\/admins\/(\d+)$/);
    if (adminMatch && method === "DELETE") {
        const user = await requireUser(event);
        requireAdminLevel(user, "owner");
        const id = Number(adminMatch[1]);
        const moderator = await resultOf(db.from("admins")
            .select("user_id")
            .eq("user_id", id)
            .eq("admin_level", "moderator")
            .neq("user_id", user.id)
            .maybeSingle());
        if (!moderator) throw new HttpError(404, "Minor admin not found.");
        await resultOf(db.from("users").delete().eq("id", id));
        return json(200, { ok: true });
    }

    if (pathname === "/api/admin/workers" && method === "GET") {
        const user = await requireUser(event);
        requireRole(user, "admin");
        const profiles = await resultOf(db.from("worker_profiles")
            .select("user_id,skill,location,application_status")
            .order("user_id"));
        const ids = profiles.map(profile => profile.user_id);
        const users = ids.length
            ? await resultOf(db.from("users").select("id,name,phone,has_avatar").in("id", ids))
            : [];
        const usersById = new Map(users.map(account => [Number(account.id), account]));
        const workers = profiles.map(profile => {
            const account = usersById.get(Number(profile.user_id));
            return {
                id: Number(profile.user_id),
                name: account?.name,
                phone: account?.phone,
                skill: profile.skill,
                location: profile.location,
                status: profile.application_status,
                avatarUrl: account?.has_avatar ? `/api/users/${profile.user_id}/avatar` : null
            };
        }).sort((left, right) => left.name.localeCompare(right.name));
        return json(200, { workers });
    }

    const workerAdminMatch = pathname.match(/^\/api\/admin\/workers\/(\d+)$/);
    if (workerAdminMatch && method === "DELETE") {
        const user = await requireUser(event);
        requireAdminLevel(user, "owner");
        const workerId = Number(workerAdminMatch[1]);
        const profile = await resultOf(db.from("worker_profiles")
            .select("user_id")
            .eq("user_id", workerId)
            .maybeSingle());
        if (!profile) throw new HttpError(404, "Worker account not found.");
        const removed = await resultOf(db.from("users")
            .delete()
            .eq("id", workerId)
            .eq("role", "worker")
            .select("id"));
        if (!removed.length) throw new HttpError(404, "Worker account not found.");
        return json(200, { ok: true });
    }

    const applicationMatch = pathname.match(/^\/api\/admin\/applications\/(\d+)$/);
    if (applicationMatch && method === "PATCH") {
        const user = await requireUser(event);
        requireRole(user, "admin");
        const body = await parseBody(event);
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
        const updated = await resultOf(db.from("worker_profiles")
            .update({
                application_status: body.status,
                review_note: note,
                reviewed_at: Date.now()
            })
            .eq("user_id", Number(applicationMatch[1]))
            .in("application_status", ["pending", "rejected"])
            .select("user_id"));
        if (!updated.length) throw new HttpError(404, "Pending worker application not found.");
        return json(200, { workerId: Number(applicationMatch[1]), status: body.status });
    }

    if (pathname === "/api/requests" && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "client");
        const body = await parseBody(event);
        const workerId = Number(body.workerId);
        if (!Number.isSafeInteger(workerId) || workerId <= 0 || workerId === user.id) {
            throw new HttpError(400, "Choose a valid worker.");
        }
        const message = validateText(body.message, "Message", 5, 2000);
        const profile = await resultOf(db.from("worker_profiles")
            .select("user_id")
            .eq("user_id", workerId)
            .eq("application_status", "approved")
            .maybeSingle());
        if (!profile) throw new HttpError(404, "That worker profile could not be found.");
        const created = await resultOf(db.from("contact_requests").insert({
            client_id: user.id,
            worker_id: workerId,
            message,
            created_at: Date.now()
        }).select("id").single());
        return json(201, { requestId: Number(created.id) });
    }

    if (pathname === "/api/requests" && method === "GET") {
        const user = await requireUser(event);
        if (user.role !== "worker" && user.role !== "client") {
            throw new HttpError(403, "This action is not available to administrators.");
        }
        if (user.role === "worker" && user.workerProfile.applicationStatus !== "approved") {
            throw new HttpError(403, "Your worker application must be approved before using the inbox.");
        }
        const isWorker = user.role === "worker";
        const requests = await resultOf(db.from("contact_requests")
            .select("id,message,status,created_at,client_id,worker_id")
            .eq(isWorker ? "worker_id" : "client_id", user.id)
            .order("created_at", { ascending: false }));
        const contactIds = requests.map(item => isWorker ? item.client_id : item.worker_id);
        const profileIds = isWorker ? requests.map(item => item.worker_id) : contactIds;
        const [contacts, profiles] = await Promise.all([
            contactIds.length
                ? resultOf(db.from("users").select("id,name,phone,has_avatar").in("id", contactIds))
                : [],
            profileIds.length
                ? resultOf(db.from("worker_profiles").select("user_id,skill,location").in("user_id", profileIds))
                : []
        ]);
        const contactMap = new Map(contacts.map(contact => [Number(contact.id), contact]));
        const profileMap = new Map(profiles.map(profile => [Number(profile.user_id), profile]));
        return json(200, {
            requests: requests.map(item => {
                const contact = contactMap.get(Number(isWorker ? item.client_id : item.worker_id));
                const profile = profileMap.get(Number(item.worker_id));
                return {
                    id: Number(item.id),
                    message: item.message,
                    status: item.status,
                    createdAt: new Date(Number(item.created_at)).toISOString(),
                    contactName: contact?.name,
                    contactPhone: isWorker ? contact?.phone : null,
                    contactAvatarUrl: contact?.has_avatar
                        ? `/api/users/${contact.id}/avatar`
                        : null,
                    skill: profile?.skill,
                    location: profile?.location
                };
            })
        });
    }

    const requestMatch = pathname.match(/^\/api\/requests\/(\d+)$/);
    if (requestMatch && method === "PATCH") {
        const user = await requireUser(event);
        requireRole(user, "worker");
        if (user.workerProfile.applicationStatus !== "approved") {
            throw new HttpError(403, "Your worker application must be approved before managing requests.");
        }
        const body = await parseBody(event);
        if (body.status !== "accepted" && body.status !== "closed") {
            throw new HttpError(400, "Status must be accepted or closed.");
        }
        const updated = await resultOf(db.from("contact_requests")
            .update({ status: body.status })
            .eq("id", Number(requestMatch[1]))
            .eq("worker_id", user.id)
            .select("id"));
        if (!updated.length) throw new HttpError(404, "Request not found.");
        return json(200, { id: Number(requestMatch[1]), status: body.status });
    }

    if (pathname === "/api/worker-profile" && method === "PUT") {
        const user = await requireUser(event);
        requireRole(user, "worker");
        const body = await parseBody(event);
        const name = validateText(body.name, "Name", 2, 80);
        const skill = validateText(body.skill, "Skill", 2, 80);
        const location = validateText(body.location, "Location", 2, 120);
        const description = stringValue(body.description).slice(0, 500);
        const price = stringValue(body.price).slice(0, 80);
        await resultOf(db.rpc("update_gamskills_worker_profile", {
            p_user_id: user.id,
            p_name: name,
            p_skill: skill,
            p_location: location,
            p_description: description,
            p_price: price
        }));
        const updatedUser = await getUserById(user.id);
        return json(200, { user: safeUser(updatedUser) });
    }

    throw new HttpError(404, "API endpoint not found.");
}

exports.handler = async event => {
    try {
        const url = new URL(event.rawUrl || `https://netlify.local${event.path || "/"}`);
        const pathname = url.pathname.replace(/^\/\.netlify\/functions\/api(?=\/|$)/, "/api");
        return await handleApi(event, pathname, url.searchParams);
    } catch (error) {
        return errorResponse(error);
    }
};
