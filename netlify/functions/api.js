"use strict";

const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { createClient } = require("@supabase/supabase-js");
const { InvalidImageError, normalizeImage } = require("../../api/media");
const { WaveApiError, createCheckoutSession, getCheckoutSession } = require("../../api/wave");

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE = "gamskills_session";
const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_PROFILE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_VOICE_NOTE_BYTES = 1.5 * 1024 * 1024;
const WAVE_CURRENCY = process.env.WAVE_CURRENCY || "GMD";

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

async function releaseAgreement(db, agreementId, expectedStatus) {
    let result;
    try {
        result = await resultOf(db.rpc("release_gamskills_agreement", {
            p_agreement_id: agreementId,
            p_expected_status: expectedStatus,
            p_now: Date.now()
        }));
    } catch (error) {
        if (error && error.code === "P0001") {
            throw new HttpError(409, "This agreement can no longer release funds.");
        }
        throw error;
    }
    const released = Array.isArray(result) ? result[0] : result;
    if (!released) throw new HttpError(409, "This agreement can no longer release funds.");
    return {
        commissionGmd: Number(released.commission_gmd),
        workerCreditGmd: 0
    };
}

function errorResponse(error) {
    if (error instanceof HttpError || error instanceof InvalidImageError) {
        return json(error.status, { error: error.message });
    }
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
        const normalizedImage = await normalizeImage(body.image);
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

    if (pathname === "/api/worker-portfolio" && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "worker");
        const body = await parseBody(event, Math.ceil(MAX_PROFILE_IMAGE_BYTES * 4 / 3) + 4096);
        const caption = stringValue(body.caption).slice(0, 300);
        const image = await normalizeImage(body.image);
        const photos = await resultOf(db.from("worker_portfolio")
            .select("slot").eq("worker_id", user.id));
        const usedSlots = photos.map(photo => Number(photo.slot));
        const slot = [1, 2].find(value => !usedSlots.includes(value));
        if (!slot) throw new HttpError(409, "A worker profile can contain at most two work photos.");
        let created;
        try {
            created = await resultOf(db.from("worker_portfolio").insert({
                worker_id: user.id,
                slot,
                image_data: image.toString("base64"),
                image_mime: "image/jpeg",
                caption,
                created_at: Date.now()
            }).select("id").single());
        } catch (error) {
            if (error && error.code === "23505") {
                throw new HttpError(409, "A worker profile can contain at most two work photos.");
            }
            throw error;
        }
        return json(201, { id: Number(created.id), caption });
    }

    if (pathname === "/api/worker-portfolio" && method === "GET") {
        const user = await requireUser(event);
        requireRole(user, "worker");
        const photos = await resultOf(db.from("worker_portfolio")
            .select("id,image_data,image_mime,caption,created_at")
            .eq("worker_id", user.id)
            .order("created_at", { ascending: false }));
        return json(200, {
            photos: photos.map(photo => ({
                id: Number(photo.id),
                imageData: photo.image_data,
                mimeType: photo.image_mime,
                caption: photo.caption,
                createdAt: new Date(Number(photo.created_at)).toISOString()
            }))
        });
    }

    const portfolioMatch = pathname.match(/^\/api\/worker-portfolio\/(\d+)$/);
    if (portfolioMatch && method === "DELETE") {
        const user = await requireUser(event);
        requireRole(user, "worker");
        const removed = await resultOf(db.from("worker_portfolio")
            .delete().eq("id", Number(portfolioMatch[1])).eq("worker_id", user.id).select("id"));
        if (!removed.length) throw new HttpError(404, "Work photo not found.");
        return json(200, { ok: true });
    }

    const portfolioCommentsMatch = pathname.match(/^\/api\/portfolio\/(\d+)\/comments$/);
    if (portfolioCommentsMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "client");
        const body = await parseBody(event);
        const comment = validateText(body.comment, "Comment", 2, 500);
        const photo = await resultOf(db.from("worker_portfolio")
            .select("worker_id")
            .eq("id", Number(portfolioCommentsMatch[1]))
            .maybeSingle());
        if (!photo) throw new HttpError(404, "Work photo not found.");
        const profile = await resultOf(db.from("worker_profiles")
            .select("user_id")
            .eq("user_id", photo.worker_id)
            .eq("application_status", "approved")
            .maybeSingle());
        if (!profile) throw new HttpError(404, "Work photo not found.");
        const contact = await resultOf(db.from("contact_requests")
            .select("id").eq("client_id", user.id).eq("worker_id", photo.worker_id).limit(1).maybeSingle());
        if (!contact) throw new HttpError(403, "Contact the worker before commenting on their work.");
        const created = await resultOf(db.from("portfolio_comments").insert({
            portfolio_id: Number(portfolioCommentsMatch[1]),
            author_id: user.id,
            comment,
            created_at: Date.now()
        }).select("id").single());
        return json(201, { id: Number(created.id), comment });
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
        const referralCode = stringValue(body.referralCode).toUpperCase();
        const referral = referralCode
            ? await resultOf(db.from("referral_codes").select("id").eq("code", referralCode).maybeSingle())
            : null;
        if (referralCode && !referral) throw new HttpError(400, "That referral link is no longer valid.");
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
        if (referral) {
            await resultOf(db.from("referral_events").insert({
                referral_id: referral.id,
                event_type: "signup",
                user_id: userId,
                created_at: Date.now()
            }));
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

    const referralVisitMatch = pathname.match(/^\/api\/referrals\/([A-Z0-9]{6,16})\/visit$/i);
    if (referralVisitMatch && method === "POST") {
        const code = referralVisitMatch[1].toUpperCase();
        const referral = await resultOf(db.from("referral_codes")
            .select("id").eq("code", code).maybeSingle());
        if (!referral) throw new HttpError(404, "Referral link not found.");
        await resultOf(db.from("referral_events").insert({
            referral_id: referral.id,
            event_type: "visit",
            created_at: Date.now()
        }));
        return json(200, { ok: true });
    }

    const workerProfileMatch = pathname.match(/^\/api\/workers\/(\d+)$/);
    if (workerProfileMatch && method === "GET") {
        const workerId = Number(workerProfileMatch[1]);
        const profile = await resultOf(db.from("worker_profiles")
            .select("user_id,skill,location,description,price")
            .eq("user_id", workerId).eq("application_status", "approved").maybeSingle());
        if (!profile) throw new HttpError(404, "Worker profile not found.");
        const [account, reviews, photos] = await Promise.all([
            resultOf(db.from("users").select("id,name,has_avatar").eq("id", workerId).single()),
            resultOf(db.from("worker_reviews")
                .select("rating,feedback,created_at,reviewer_id")
                .eq("worker_id", workerId).order("created_at", { ascending: false })),
            resultOf(db.from("worker_portfolio")
                .select("id,image_data,image_mime,caption,created_at")
                .eq("worker_id", workerId).order("created_at", { ascending: false }))
        ]);
        const photoIds = photos.map(photo => photo.id);
        const comments = photoIds.length
            ? await resultOf(db.from("portfolio_comments")
                .select("portfolio_id,author_id,comment,created_at")
                .in("portfolio_id", photoIds).order("created_at"))
            : [];
        const reviewerIds = [...new Set(reviews.map(review => review.reviewer_id))];
        const commentAuthorIds = [...new Set(comments.map(comment => comment.author_id))];
        const [reviewers, commentAuthors] = await Promise.all([
            reviewerIds.length
                ? resultOf(db.from("users").select("id,name").in("id", reviewerIds))
                : [],
            commentAuthorIds.length
                ? resultOf(db.from("users").select("id,name").in("id", commentAuthorIds))
                : []
        ]);
        const reviewerNames = new Map(reviewers.map(item => [Number(item.id), item.name]));
        const commentAuthorNames = new Map(commentAuthors.map(item => [Number(item.id), item.name]));
        const averageRating = reviews.length
            ? Number((reviews.reduce((sum, review) => sum + Number(review.rating), 0) / reviews.length).toFixed(1))
            : null;
        return json(200, {
            worker: {
                id: Number(workerId),
                name: account.name,
                skill: profile.skill,
                location: profile.location,
                description: profile.description,
                price: profile.price,
                avatarUrl: account.has_avatar ? `/api/users/${workerId}/avatar` : null,
                averageRating,
                reviewCount: reviews.length,
                reviews: reviews.map(review => ({
                    rating: Number(review.rating),
                    feedback: review.feedback,
                    reviewerName: reviewerNames.get(Number(review.reviewer_id)) || "Client",
                    createdAt: new Date(Number(review.created_at)).toISOString()
                })),
                photos: photos.map(photo => ({
                    id: Number(photo.id),
                    imageData: photo.image_data,
                    mimeType: photo.image_mime,
                    caption: photo.caption,
                    comments: comments.filter(comment => Number(comment.portfolio_id) === Number(photo.id))
                        .map(comment => ({
                            comment: comment.comment,
                            authorName: commentAuthorNames.get(Number(comment.author_id)) || "Client",
                            createdAt: new Date(Number(comment.created_at)).toISOString()
                        }))
                }))
            }
        });
    }

    if (pathname === "/api/admin/referrals" && method === "GET") {
        const user = await requireUser(event);
        requireAdminLevel(user, "owner");
        const codes = await resultOf(db.from("referral_codes")
            .select("id,code,promoter_name,promoter_phone,created_at")
            .order("created_at", { ascending: false }));
        const ids = codes.map(code => code.id);
        const events = ids.length
            ? await resultOf(db.from("referral_events")
                .select("referral_id,event_type").in("referral_id", ids))
            : [];
        const metrics = new Map();
        for (const item of events) {
            const key = Number(item.referral_id);
            const current = metrics.get(key) || { visits: 0, signups: 0 };
            if (item.event_type === "visit") current.visits += 1;
            if (item.event_type === "signup") current.signups += 1;
            metrics.set(key, current);
        }
        return json(200, {
            referrals: codes.map(code => ({
                id: Number(code.id),
                code: code.code,
                promoterName: code.promoter_name,
                promoterPhone: code.promoter_phone,
                visits: metrics.get(Number(code.id))?.visits || 0,
                signups: metrics.get(Number(code.id))?.signups || 0,
                createdAt: new Date(Number(code.created_at)).toISOString(),
                shareUrl: `/index.html?ref=${encodeURIComponent(code.code)}`
            }))
        });
    }

    if (pathname === "/api/admin/referrals" && method === "POST") {
        const user = await requireUser(event);
        requireAdminLevel(user, "owner");
        const body = await parseBody(event);
        const promoterName = validateText(body.promoterName, "Promoter name", 2, 80);
        const promoterPhone = validatePhone(body.promoterPhone);
        const code = crypto.randomBytes(6).toString("hex").toUpperCase();
        const created = await resultOf(db.from("referral_codes").insert({
            code,
            promoter_name: promoterName,
            promoter_phone: promoterPhone,
            created_by: user.id,
            created_at: Date.now()
        }).select("id").single());
        return json(201, {
            id: Number(created.id),
            code,
            promoterName,
            promoterPhone,
            shareUrl: `/index.html?ref=${encodeURIComponent(code)}`
        });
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
        const ratings = ids.length
            ? await resultOf(db.from("worker_reviews").select("worker_id,rating").in("worker_id", ids))
            : [];
        const usersById = new Map(users.map(user => [Number(user.id), user]));
        const ratingsByWorker = new Map();
        for (const review of ratings) {
            const values = ratingsByWorker.get(Number(review.worker_id)) || [];
            values.push(Number(review.rating));
            ratingsByWorker.set(Number(review.worker_id), values);
        }
        const workers = profiles.map(profile => {
            const user = usersById.get(Number(profile.user_id));
            const workerRatings = ratingsByWorker.get(Number(profile.user_id)) || [];
            return {
                id: Number(profile.user_id),
                name: user?.name,
                skill: profile.skill,
                location: profile.location,
                description: profile.description,
                price: profile.price,
                avatarUrl: user?.has_avatar ? `/api/users/${profile.user_id}/avatar` : null,
                profileUrl: `/Pages/worker.html?id=${profile.user_id}`,
                averageRating: workerRatings.length
                    ? Number((workerRatings.reduce((sum, rating) => sum + rating, 0) / workerRatings.length).toFixed(1))
                    : null,
                reviewCount: workerRatings.length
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
        const requestIds = requests.map(item => item.id);
        const [contacts, profiles, agreements] = await Promise.all([
            contactIds.length
                ? resultOf(db.from("users").select("id,name,phone,has_avatar").in("id", contactIds))
                : [],
            profileIds.length
                ? resultOf(db.from("worker_profiles").select("user_id,skill,location").in("user_id", profileIds))
                : [],
            requestIds.length
                ? resultOf(db.from("work_agreements")
                    .select("id,request_id,amount_gmd,scope,status,client_payment_reference,worker_payment_confirmed_at,commission_gmd,fee_status,fee_wave_launch_url,dispute_reason")
                    .in("request_id", requestIds))
                : []
        ]);
        const reviews = !isWorker && requestIds.length
            ? await resultOf(db.from("worker_reviews").select("request_id").in("request_id", requestIds))
            : [];
        const reviewedRequestIds = new Set(reviews.map(item => Number(item.request_id)));
        const agreementMap = new Map(agreements.map(item => [Number(item.request_id), item]));
        const contactMap = new Map(contacts.map(contact => [Number(contact.id), contact]));
        const profileMap = new Map(profiles.map(profile => [Number(profile.user_id), profile]));
        return json(200, {
            requests: requests.map(item => {
                const contact = contactMap.get(Number(isWorker ? item.client_id : item.worker_id));
                const profile = profileMap.get(Number(item.worker_id));
                const agreement = agreementMap.get(Number(item.id));
                return {
                    id: Number(item.id),
                    message: item.message,
                    status: item.status,
                    createdAt: new Date(Number(item.created_at)).toISOString(),
                    contactName: contact?.name,
                    contactPhone: isWorker ? contact?.phone : null,
                    workerPaymentPhone: !isWorker && agreement &&
                        ["agreed", "in_progress", "submitted"].includes(agreement.status)
                        ? contact?.phone
                        : null,
                    contactAvatarUrl: contact?.has_avatar
                        ? `/api/users/${contact.id}/avatar`
                        : null,
                    skill: profile?.skill,
                    location: profile?.location,
                    hasReview: reviewedRequestIds.has(Number(item.id)),
                    agreement: agreement ? {
                        id: Number(agreement.id),
                        amountGmd: Number(agreement.amount_gmd),
                        scope: agreement.scope,
                        status: agreement.status,
                        clientPaymentReference: agreement.client_payment_reference,
                        workerPaymentConfirmed: Boolean(agreement.worker_payment_confirmed_at),
                        feeGmd: Number(agreement.commission_gmd),
                        feeStatus: agreement.fee_status,
                        feeCheckoutUrl: agreement.fee_wave_launch_url,
                        disputeReason: agreement.dispute_reason
                    } : null
                };
            })
        });
    }

    const offerMatch = pathname.match(/^\/api\/requests\/(\d+)\/agreement$/);
    if (offerMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "worker");
        if (user.workerProfile.applicationStatus !== "approved") {
            throw new HttpError(403, "Your worker application must be approved before proposing an agreement.");
        }
        const body = await parseBody(event);
        const amountGmd = Number(body.amountGmd);
        if (!Number.isSafeInteger(amountGmd) || amountGmd < 1 || amountGmd > 10_000_000) {
            throw new HttpError(400, "Enter an amount between D1 and D10,000,000.");
        }
        const scope = validateText(body.scope, "Job details", 5, 2000);
        const job = await resultOf(db.from("contact_requests")
            .select("id,client_id")
            .eq("id", Number(offerMatch[1]))
            .eq("worker_id", user.id)
            .eq("status", "accepted")
            .maybeSingle());
        if (!job) throw new HttpError(404, "Accept the client request before proposing an agreement.");
        const existing = await resultOf(db.from("work_agreements")
            .select("id,status").eq("request_id", job.id).maybeSingle());
        if (existing && existing.status !== "proposed") {
            throw new HttpError(409, "This request already has an agreed or active job.");
        }
        const now = Date.now();
        if (existing) {
            const updated = await resultOf(db.from("work_agreements")
                .update({ amount_gmd: amountGmd, scope, updated_at: now })
                .eq("id", existing.id).eq("status", "proposed").select("id"));
            if (!updated.length) throw new HttpError(409, "This request already has an agreed or active job.");
            return json(200, { agreementId: Number(existing.id), status: "proposed" });
        }
        const created = await resultOf(db.from("work_agreements").insert({
            request_id: job.id,
            client_id: job.client_id,
            worker_id: user.id,
            amount_gmd: amountGmd,
            scope,
            status: "proposed",
            created_at: now,
            updated_at: now
        }).select("id").single());
        return json(201, { agreementId: Number(created.id), status: "proposed" });
    }

    const agreementAcceptMatch = pathname.match(/^\/api\/agreements\/(\d+)\/accept$/);
    if (agreementAcceptMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "client");
        const updated = await resultOf(db.from("work_agreements")
            .update({ status: "agreed", updated_at: Date.now() })
            .eq("id", Number(agreementAcceptMatch[1]))
            .eq("client_id", user.id)
            .eq("status", "proposed")
            .select("id"));
        if (!updated.length) throw new HttpError(404, "Agreement not found or no longer available.");
        return json(200, { agreementId: Number(agreementAcceptMatch[1]), status: "agreed" });
    }

    const paymentSentMatch = pathname.match(/^\/api\/agreements\/(\d+)\/payment-sent$/);
    if (paymentSentMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "client");
        const body = await parseBody(event);
        const reference = validateText(body.paymentReference, "Worker payment reference", 4, 120);
        const updated = await resultOf(db.from("work_agreements")
            .update({ client_payment_reference: reference, updated_at: Date.now() })
            .eq("id", Number(paymentSentMatch[1]))
            .eq("client_id", user.id)
            .eq("status", "submitted")
            .eq("client_payment_reference", "")
            .select("id"));
        if (!updated.length) throw new HttpError(409, "Payment details cannot be changed for this agreement.");
        return json(200, { status: "payment-reported" });
    }

    const paymentReceivedMatch = pathname.match(/^\/api\/agreements\/(\d+)\/payment-received$/);
    if (paymentReceivedMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "worker");
        const updated = await resultOf(db.from("work_agreements")
            .update({ worker_payment_confirmed_at: Date.now(), updated_at: Date.now() })
            .eq("id", Number(paymentReceivedMatch[1]))
            .eq("worker_id", user.id)
            .eq("status", "submitted")
            .neq("client_payment_reference", "")
            .is("worker_payment_confirmed_at", null)
            .select("id"));
        if (!updated.length) throw new HttpError(409, "There is no unconfirmed direct payment for this job.");
        return json(200, { status: "payment-confirmed" });
    }

    const feeCheckoutMatch = pathname.match(/^\/api\/agreements\/(\d+)\/fee-checkout$/);
    if (feeCheckoutMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "client");
        const agreement = await resultOf(db.from("work_agreements")
            .select("id,commission_gmd,status,fee_status,fee_wave_checkout_id,fee_wave_launch_url")
            .eq("id", Number(feeCheckoutMatch[1]))
            .eq("client_id", user.id)
            .maybeSingle());
        if (!agreement) throw new HttpError(404, "Agreement not found.");
        if (agreement.status !== "released" || agreement.fee_status !== "due") {
            throw new HttpError(409, "The GamSkills service fee is not due for this job.");
        }
        if (agreement.fee_wave_checkout_id && agreement.fee_wave_launch_url) {
            return json(200, { checkoutUrl: agreement.fee_wave_launch_url });
        }
        if (agreement.fee_wave_checkout_id === "pending") {
            throw new HttpError(409, "This fee checkout is being verified. Contact support before retrying.");
        }
        const apiKey = process.env.WAVE_API_KEY;
        if (!apiKey) throw new HttpError(503, "GamSkills fee checkout is not configured. The owner must add WAVE_API_KEY in deployment secrets.");
        if (!/^[A-Z]{3}$/.test(WAVE_CURRENCY)) throw new HttpError(500, "WAVE_CURRENCY must be a three-letter ISO code.");
        const headers = Object.fromEntries(
            Object.entries(event.headers || {}).map(([key, value]) => [key.toLowerCase(), value])
        );
        const publicUrl = process.env.PUBLIC_SITE_URL ||
            `${headers["x-forwarded-proto"] || "https"}://${headers["x-forwarded-host"] || headers.host || ""}`;
        let origin;
        try {
            const configuredUrl = new URL(publicUrl);
            if (!["http:", "https:"].includes(configuredUrl.protocol)) throw new Error("Invalid protocol.");
            origin = configuredUrl.origin;
        } catch {
            throw new HttpError(500, "Set PUBLIC_SITE_URL to the public GamSkills website URL.");
        }
        const locked = await resultOf(db.from("work_agreements")
            .update({ fee_wave_checkout_id: "pending", updated_at: Date.now() })
            .eq("id", agreement.id)
            .eq("status", "released")
            .eq("fee_status", "due")
            .is("fee_wave_checkout_id", null)
            .select("id"));
        if (!locked.length) throw new HttpError(409, "This fee checkout has already changed.");
        let checkout;
        try {
            checkout = await createCheckoutSession(apiKey, {
                amount: agreement.commission_gmd,
                currency: WAVE_CURRENCY,
                clientReference: `gamskills-fee-${agreement.id}`,
                successUrl: `${origin}/Pages/inbox.html?agreement=${agreement.id}`,
                errorUrl: `${origin}/Pages/inbox.html?agreement=${agreement.id}&payment=failed`
            });
        } catch (error) {
            if (error instanceof WaveApiError) {
                await resultOf(db.from("work_agreements")
                    .update({ fee_wave_checkout_id: null, updated_at: Date.now() })
                    .eq("id", agreement.id).eq("fee_wave_checkout_id", "pending"));
                throw new HttpError(502, error.message);
            }
            throw error;
        }
        const updated = await resultOf(db.from("work_agreements")
            .update({
                fee_wave_checkout_id: checkout.id,
                fee_wave_launch_url: checkout.launchUrl,
                updated_at: Date.now()
            })
            .eq("id", agreement.id)
            .eq("fee_wave_checkout_id", "pending")
            .select("id"));
        if (!updated.length) throw new HttpError(409, "This fee checkout has already changed.");
        return json(200, { checkoutUrl: checkout.launchUrl });
    }

    const agreementMatch = pathname.match(/^\/api\/agreements\/(\d+)$/);
    if (agreementMatch && method === "GET") {
        const user = await requireUser(event);
        const agreement = await resultOf(db.from("work_agreements")
            .select("*").eq("id", Number(agreementMatch[1])).maybeSingle());
        if (!agreement || (user.role !== "admin" &&
            user.id !== Number(agreement.client_id) && user.id !== Number(agreement.worker_id))) {
            throw new HttpError(404, "Agreement not found.");
        }
        let feePaymentStatus = agreement.fee_status === "paid" ? "succeeded" : null;
        if (agreement.fee_status === "due" &&
            agreement.fee_wave_checkout_id &&
            agreement.fee_wave_checkout_id !== "pending" &&
            process.env.WAVE_API_KEY) {
            let checkout;
            try {
                checkout = await getCheckoutSession(
                    process.env.WAVE_API_KEY, agreement.fee_wave_checkout_id);
            } catch (error) {
                if (error instanceof WaveApiError) throw new HttpError(502, error.message);
                throw error;
            }
            if (checkout.client_reference !== `gamskills-fee-${agreement.id}` ||
                String(checkout.amount) !== String(agreement.commission_gmd) ||
                checkout.currency !== WAVE_CURRENCY) {
                throw new HttpError(502, "Wave payment details do not match the GamSkills fee.");
            }
            feePaymentStatus = checkout.payment_status;
            if (checkout.checkout_status === "complete" && checkout.payment_status === "succeeded") {
                const updated = await resultOf(db.from("work_agreements")
                    .update({
                        fee_status: "paid",
                        fee_paid_at: Date.now(),
                        updated_at: Date.now()
                    })
                    .eq("id", agreement.id).eq("status", "released")
                    .eq("fee_status", "due").select("id"));
                if (updated.length) agreement.fee_status = "paid";
            }
        }
        let workerPaymentPhone = null;
        if (user.role === "client" &&
            ["agreed", "in_progress", "submitted"].includes(agreement.status)) {
            const worker = await resultOf(db.from("users")
                .select("phone").eq("id", Number(agreement.worker_id)).maybeSingle());
            workerPaymentPhone = worker?.phone || null;
        }
        const evidence = await resultOf(db.from("work_evidence")
            .select("id,kind,image_mime,caption,created_at")
            .eq("agreement_id", agreement.id).order("kind"));
        return json(200, {
            agreement: {
                id: Number(agreement.id),
                requestId: Number(agreement.request_id),
                amountGmd: Number(agreement.amount_gmd),
                scope: agreement.scope,
                status: agreement.status,
                disputeReason: agreement.dispute_reason,
                workerPaymentPhone,
                clientPaymentReference: agreement.client_payment_reference,
                workerPaymentConfirmed: Boolean(agreement.worker_payment_confirmed_at),
                commissionGmd: Number(agreement.commission_gmd),
                feeStatus: agreement.fee_status,
                feeCheckoutUrl: agreement.fee_wave_launch_url,
                feePaymentStatus,
                evidence: evidence.map(item => ({
                    id: Number(item.id),
                    kind: item.kind,
                    mimeType: item.image_mime,
                    caption: item.caption,
                    imageUrl: `/api/agreements/${agreement.id}/evidence/${item.id}`,
                    createdAt: new Date(Number(item.created_at)).toISOString()
                }))
            }
        });
    }

    const agreementStartMatch = pathname.match(/^\/api\/agreements\/(\d+)\/start$/);
    if (agreementStartMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "worker");
        const updated = await resultOf(db.from("work_agreements")
            .update({ status: "in_progress", updated_at: Date.now() })
            .eq("id", Number(agreementStartMatch[1]))
            .eq("worker_id", user.id)
            .eq("status", "agreed")
            .select("id"));
        if (!updated.length) throw new HttpError(409, "The client must agree to the job price before work starts.");
        return json(200, { status: "in_progress" });
    }

    const evidenceImageMatch = pathname.match(/^\/api\/agreements\/(\d+)\/evidence\/(\d+)$/);
    if (evidenceImageMatch && method === "GET") {
        const user = await requireUser(event);
        const item = await resultOf(db.from("work_evidence")
            .select("image_data,image_mime,agreement_id")
            .eq("id", Number(evidenceImageMatch[2]))
            .eq("agreement_id", Number(evidenceImageMatch[1]))
            .maybeSingle());
        if (!item) throw new HttpError(404, "Work photo not found.");
        const agreement = await resultOf(db.from("work_agreements")
            .select("client_id,worker_id").eq("id", item.agreement_id).maybeSingle());
        if (!agreement || (user.role !== "admin" &&
            user.id !== Number(agreement.client_id) && user.id !== Number(agreement.worker_id))) {
            throw new HttpError(404, "Work photo not found.");
        }
        return {
            statusCode: 200,
            headers: {
                "Content-Type": item.image_mime,
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff"
            },
            body: Buffer.from(item.image_data, "base64").toString("base64"),
            isBase64Encoded: true
        };
    }

    const evidenceMatch = pathname.match(/^\/api\/agreements\/(\d+)\/evidence$/);
    if (evidenceMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "worker");
        const agreement = await resultOf(db.from("work_agreements")
            .select("id,status").eq("id", Number(evidenceMatch[1])).eq("worker_id", user.id).maybeSingle());
        if (!agreement) throw new HttpError(404, "Agreement not found.");
        const body = await parseBody(event, Math.ceil(MAX_PROFILE_IMAGE_BYTES * 4 / 3) + 4096);
        if (body.kind !== "before" && body.kind !== "after") {
            throw new HttpError(400, "Choose a before-work or after-work photo.");
        }
        if (body.kind === "before" && agreement.status !== "in_progress") {
            throw new HttpError(409, "Start the agreed job before uploading the before-work photo.");
        }
        if (body.kind === "after" && agreement.status !== "in_progress") {
            throw new HttpError(409, "Start the agreed job before submitting after-work photos.");
        }
        if (body.kind === "after") {
            const beforePhoto = await resultOf(db.from("work_evidence")
                .select("id").eq("agreement_id", agreement.id).eq("kind", "before").maybeSingle());
            if (!beforePhoto) throw new HttpError(409, "Upload the before-work photo before the after-work photo.");
        }
        const image = await normalizeImage(body.image);
        const now = Date.now();
        const saved = await resultOf(db.from("work_evidence").upsert({
            agreement_id: agreement.id,
            worker_id: user.id,
            kind: body.kind,
            image_data: image.toString("base64"),
            image_mime: "image/jpeg",
            caption: stringValue(body.caption).slice(0, 300),
            created_at: now
        }, { onConflict: "agreement_id,kind" }).select("id").single());
        if (body.kind === "after") {
            await resultOf(db.from("work_agreements").update({
                status: "submitted", updated_at: now
            }).eq("id", agreement.id).eq("status", "in_progress"));
        }
        return json(201, { kind: body.kind, id: Number(saved.id) });
    }

    const agreementApproveMatch = pathname.match(/^\/api\/agreements\/(\d+)\/approve$/);
    if (agreementApproveMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "client");
        const agreement = await resultOf(db.from("work_agreements")
            .select("id,client_payment_reference,worker_payment_confirmed_at")
            .eq("id", Number(agreementApproveMatch[1]))
            .eq("client_id", user.id).eq("status", "submitted").maybeSingle());
        if (!agreement) throw new HttpError(409, "The completed job and after-work photo must be submitted before approval.");
        if (!agreement.client_payment_reference || !agreement.worker_payment_confirmed_at) {
            throw new HttpError(409, "Wait for the worker to confirm they received your direct payment.");
        }
        const completion = await releaseAgreement(db, Number(agreement.id), "submitted");
        return json(200, { status: "released", ...completion });
    }

    const agreementDisputeMatch = pathname.match(/^\/api\/agreements\/(\d+)\/dispute$/);
    if (agreementDisputeMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "client");
        const body = await parseBody(event);
        const reason = validateText(body.reason, "Issue description", 5, 1000);
        const updated = await resultOf(db.from("work_agreements")
            .update({ status: "disputed", dispute_reason: reason, updated_at: Date.now() })
            .eq("id", Number(agreementDisputeMatch[1]))
            .eq("client_id", user.id)
            .in("status", ["in_progress", "submitted"])
            .select("id"));
        if (!updated.length) throw new HttpError(409, "This agreement is not available for a dispute.");
        return json(200, { status: "disputed" });
    }

    if (pathname === "/api/admin/agreements" && method === "GET") {
        const user = await requireUser(event);
        requireRole(user, "admin");
        const agreements = await resultOf(db.from("work_agreements")
            .select("id,request_id,client_id,worker_id,amount_gmd,status,dispute_reason,client_payment_reference,worker_payment_confirmed_at,commission_gmd,fee_status,fee_wave_checkout_id,created_at,updated_at")
            .order("updated_at", { ascending: false }));
        const accountIds = [...new Set(agreements.flatMap(item => [item.client_id, item.worker_id]))];
        const accounts = accountIds.length
            ? await resultOf(db.from("users").select("id,name").in("id", accountIds))
            : [];
        const names = new Map(accounts.map(account => [Number(account.id), account.name]));
        return json(200, {
            agreements: agreements.map(item => ({
                id: Number(item.id),
                requestId: Number(item.request_id),
                clientName: names.get(Number(item.client_id)),
                workerName: names.get(Number(item.worker_id)),
                amountGmd: Number(item.amount_gmd),
                status: item.status,
                disputeReason: item.dispute_reason,
                clientPaymentReference: item.client_payment_reference,
                workerPaymentConfirmed: Boolean(item.worker_payment_confirmed_at),
                feeGmd: Number(item.commission_gmd),
                feeStatus: item.fee_status,
                feeCheckoutPending: item.fee_wave_checkout_id === "pending",
                createdAt: new Date(Number(item.created_at)).toISOString()
            }))
        });
    }

    const adminAgreementMatch = pathname.match(/^\/api\/admin\/agreements\/(\d+)$/);
    if (adminAgreementMatch && method === "PATCH") {
        const user = await requireUser(event);
        requireRole(user, "admin");
        const body = await parseBody(event);
        const agreementId = Number(adminAgreementMatch[1]);
        if (body.resolution === "retry-fee-checkout") {
            requireAdminLevel(user, "owner");
            const reset = await resultOf(db.from("work_agreements")
                .update({
                    fee_wave_checkout_id: null,
                    fee_wave_launch_url: null,
                    updated_at: Date.now()
                })
                .eq("id", agreementId).eq("status", "released")
                .eq("fee_status", "due").eq("fee_wave_checkout_id", "pending")
                .select("id"));
            if (!reset.length) throw new HttpError(409, "This fee checkout is not available for retry.");
            return json(200, { feeStatus: "due" });
        }
        if (body.resolution === "release") {
            const payout = await releaseAgreement(db, agreementId, "disputed");
            return json(200, { status: "released", ...payout });
        }
        if (body.resolution === "waive-fee") {
            const updated = await resultOf(db.from("work_agreements")
                .update({
                    status: "refunded",
                    commission_gmd: 0,
                    worker_credit_gmd: 0,
                    fee_status: "waived",
                    updated_at: Date.now()
                })
                .eq("id", agreementId).eq("status", "disputed").select("id,request_id"));
            if (!updated.length) throw new HttpError(409, "This disputed agreement is no longer available.");
            await resultOf(db.from("contact_requests").update({ status: "closed" })
                .eq("id", Number(updated[0].request_id)));
            return json(200, { status: "refunded", feeStatus: "waived" });
        }
        throw new HttpError(400, "Choose a complete-job fee or waive-fee resolution.");
    }

    const messageAudioMatch = pathname.match(/^\/api\/messages\/(\d+)\/audio$/);
    if (messageAudioMatch && method === "GET") {
        const user = await requireUser(event);
        const audio = await resultOf(db.from("request_messages")
            .select("audio_data,audio_mime,request_id")
            .eq("id", Number(messageAudioMatch[1])).maybeSingle());
        if (!audio || !audio.audio_data) throw new HttpError(404, "Voice note not found.");
        const conversation = await resultOf(db.from("contact_requests")
            .select("client_id,worker_id").eq("id", audio.request_id).maybeSingle());
        if (!conversation || (user.role !== "admin" &&
            user.id !== Number(conversation.client_id) && user.id !== Number(conversation.worker_id))) {
            throw new HttpError(404, "Voice note not found.");
        }
        return {
            statusCode: 200,
            headers: {
                "Content-Type": audio.audio_mime,
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff"
            },
            body: Buffer.from(audio.audio_data, "base64").toString("base64"),
            isBase64Encoded: true
        };
    }

    const requestMessagesMatch = pathname.match(/^\/api\/requests\/(\d+)\/messages$/);
    if (requestMessagesMatch && (method === "GET" || method === "POST")) {
        const user = await requireUser(event);
        if (user.role !== "worker" && user.role !== "client") {
            throw new HttpError(403, "Only clients and workers can use this conversation.");
        }
        const requestId = Number(requestMessagesMatch[1]);
        const conversation = await resultOf(db.from("contact_requests")
            .select("id,client_id,worker_id")
            .eq("id", requestId)
            .or(`client_id.eq.${user.id},worker_id.eq.${user.id}`)
            .maybeSingle());
        if (!conversation) throw new HttpError(404, "Conversation not found.");

        if (method === "GET") {
            const rows = await resultOf(db.from("request_messages")
                .select("id,sender_id,message,audio_mime,created_at")
                .eq("request_id", requestId)
                .order("created_at", { ascending: true })
                .order("id", { ascending: true })
                .limit(500));
            const senderIds = [...new Set(rows.map(row => row.sender_id))];
            const users = senderIds.length
                ? await resultOf(db.from("users").select("id,name").in("id", senderIds))
                : [];
            const senderNames = new Map(users.map(account => [Number(account.id), account.name]));
            return json(200, {
                messages: rows.map(row => ({
                    id: Number(row.id),
                    senderId: Number(row.sender_id),
                    senderName: senderNames.get(Number(row.sender_id)),
                    message: row.message,
                    audioMime: row.audio_mime,
                    audioUrl: row.audio_mime ? `/api/messages/${row.id}/audio` : null,
                    createdAt: new Date(Number(row.created_at)).toISOString()
                }))
            });
        }

        const body = await parseBody(event, Math.ceil(MAX_VOICE_NOTE_BYTES * 4 / 3) + 8192);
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
            if (!audio.length || audio.length > MAX_VOICE_NOTE_BYTES || audio.toString("base64") !== audioData) {
                throw new HttpError(400, "Voice notes must be smaller than 1.5 MB.");
            }
        }
        if (message.length > 2000 || (!message && !audioData) || (message && audioData)) {
            throw new HttpError(400, "Send a text message or one voice note (up to 2,000 characters).");
        }
        const created = await resultOf(db.from("request_messages").insert({
            request_id: requestId,
            sender_id: user.id,
            message,
            audio_data: audioData || null,
            audio_mime: audioMime || null,
            created_at: Date.now()
        }).select("id").single());
        return json(201, { id: Number(created.id) });
    }

    if (pathname === "/api/admin/conversations" && method === "GET") {
        const user = await requireUser(event);
        requireRole(user, "admin");
        const rows = await resultOf(db.from("request_messages")
            .select("id,request_id,sender_id,message,audio_mime,created_at")
            .order("created_at", { ascending: false }).limit(1000));
        const requestIds = [...new Set(rows.map(row => row.request_id))];
        const requestsById = new Map();
        if (requestIds.length) {
            const requests = await resultOf(db.from("contact_requests")
                .select("id,client_id,worker_id,status").in("id", requestIds));
            for (const request of requests) requestsById.set(Number(request.id), request);
        }
        const userIds = [...new Set(rows.flatMap(row => {
            const request = requestsById.get(Number(row.request_id));
            return [row.sender_id, request?.client_id, request?.worker_id].filter(Boolean);
        }))];
        const accounts = userIds.length
            ? await resultOf(db.from("users").select("id,name").in("id", userIds))
            : [];
        const accountNames = new Map(accounts.map(account => [Number(account.id), account.name]));
        return json(200, {
            messages: rows.map(row => {
                const conversation = requestsById.get(Number(row.request_id));
                return {
                    id: Number(row.id),
                    requestId: Number(row.request_id),
                    senderId: Number(row.sender_id),
                    senderName: accountNames.get(Number(row.sender_id)),
                    clientName: accountNames.get(Number(conversation?.client_id)),
                    workerName: accountNames.get(Number(conversation?.worker_id)),
                    requestStatus: conversation?.status,
                    message: row.message,
                    audioMime: row.audio_mime,
                    audioUrl: row.audio_mime ? `/api/messages/${row.id}/audio` : null,
                    createdAt: new Date(Number(row.created_at)).toISOString()
                };
            })
        });
    }

    const reviewMatch = pathname.match(/^\/api\/requests\/(\d+)\/review$/);
    if (reviewMatch && method === "POST") {
        const user = await requireUser(event);
        requireRole(user, "client");
        const body = await parseBody(event);
        const rating = Number(body.rating);
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            throw new HttpError(400, "Choose a rating from 1 to 5.");
        }
        const feedback = validateText(body.feedback, "Feedback", 2, 500);
        const job = await resultOf(db.from("contact_requests")
            .select("id,worker_id,status")
            .eq("id", Number(reviewMatch[1]))
            .eq("client_id", user.id)
            .maybeSingle());
        if (!job) throw new HttpError(404, "Request not found.");
        if (job.status !== "closed") {
            throw new HttpError(409, "You can rate the worker after the request is complete.");
        }
        try {
            await resultOf(db.from("worker_reviews").insert({
                request_id: Number(reviewMatch[1]),
                reviewer_id: user.id,
                worker_id: job.worker_id,
                rating,
                feedback,
                created_at: Date.now()
            }));
        } catch (error) {
            if (error && error.code === "23505") {
                throw new HttpError(409, "You have already rated this worker for this request.");
            }
            throw error;
        }
        return json(201, { ok: true });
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
        if (body.status === "closed") {
            const agreement = await resultOf(db.from("work_agreements")
                .select("status").eq("request_id", Number(requestMatch[1])).maybeSingle());
            if (agreement && agreement.status !== "released" && agreement.status !== "refunded") {
                throw new HttpError(409, "Resolve the active job agreement before closing this request.");
            }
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
