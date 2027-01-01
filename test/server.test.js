"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, beforeEach, test } = require("node:test");
const { createAppServer } = require("../server");
const { handler: netlifyApiHandler } = require("../netlify/functions/api");
const sharp = require("sharp");

let server;
let baseUrl;
const testProfileImage = sharp({
    create: { width: 8, height: 8, channels: 3, background: "#cc8844" }
}).png().toBuffer();

before(async () => {
    server = createAppServer({ databasePath: ":memory:" });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
    server.database.exec(`
        DELETE FROM customer_care_submissions;
        DELETE FROM contact_requests;
        DELETE FROM sessions;
        DELETE FROM worker_profiles;
        DELETE FROM users;
    `);
});

after(async () => {
    await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    });
});

async function request(pathname, options = {}) {
    const response = await fetch(`${baseUrl}${pathname}`, options);
    const responseText = await response.text();
    const body = response.headers.get("content-type")?.includes("application/json")
        ? JSON.parse(responseText)
        : responseText;
    return {
        response,
        body: body || null
    };
}

async function register(role, details = {}) {
    const payload = {
        role,
        name: role === "worker" ? "A Worker" : "A Client",
        phone: role === "worker" ? "+2201234567" : "+2207654321",
        password: "correct horse battery",
        ...(role === "worker" ? {
            skill: "Tailor",
            location: "Brikama",
            description: "Clothing repairs",
            price: "D200",
            image: (await testProfileImage).toString("base64")
        } : {}),
        ...details
    };
    const result = await request("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
    });
    const cookie = result.response.headers.get("set-cookie")?.split(";")[0];
    return { ...result, cookie };
}

function authOptions(cookie, method = "GET", body) {
    const headers = { Cookie: cookie };
    const options = { method, headers };
    if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        options.body = JSON.stringify(body);
    }
    return options;
}

function createAdmin() {
    const salt = crypto.randomBytes(16).toString("hex");
    const passwordHash = crypto.scryptSync("administrator test password", salt, 64).toString("hex");
    const user = server.database.prepare(`
        INSERT INTO users (name, phone, password_salt, password_hash, role, created_at)
        VALUES ('Test Admin', '+2205550100', ?, ?, 'client', ?)
    `).run(salt, passwordHash, Date.now());
    const userId = Number(user.lastInsertRowid);
    server.database.prepare("INSERT INTO admins (user_id, created_at) VALUES (?, ?)")
        .run(userId, Date.now());
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    server.database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
        .run(tokenHash, userId, Date.now() + 60_000);
    return `gamskills_session=${token}`;
}

test("static pages are served without exposing backend files", async () => {
    const home = await request("/");
    assert.equal(home.response.status, 200);
    assert.match(home.response.headers.get("content-type"), /text\/html/);
    assert.match(home.body, /href="\/Pages\/customer_care\.html"/);
    const customerCare = await request("/Pages/customer_care.html");
    assert.equal(customerCare.response.status, 200);
    assert.match(customerCare.body, /id="customer-care-form"/);
    const passwordReset = await request("/Pages/reset_password.html");
    assert.equal(passwordReset.response.status, 200);
    assert.match(passwordReset.body, /id="password-reset-form"/);
    const workerSignup = await request("/Pages/signup.html");
    assert.equal(workerSignup.response.status, 200);
    assert.match(workerSignup.body, /<input id="worker-photo"[^>]*required/);
    const demoPage = await request("/portfolio-demo");
    assert.equal(demoPage.response.status, 404);
    const demoSource = await request("/Pages/demo.html");
    assert.equal(demoSource.response.status, 404);

    const betaApp = await request("/beta-app/");
    assert.equal(betaApp.response.status, 200);
    assert.match(betaApp.body, /GamSkills Beta/);
    const betaManifest = await request("/beta-app/manifest.webmanifest");
    assert.equal(betaManifest.response.status, 200);
    assert.equal(betaManifest.response.headers.get("content-type"), "application/manifest+json");
    const betaWorker = await request("/beta-app/sw.js");
    assert.equal(betaWorker.response.status, 200);
    assert.equal(betaWorker.response.headers.get("service-worker-allowed"), "/");

    const source = await request("/server.js");
    assert.equal(source.response.status, 404);
    const profile = await fetch(`${baseUrl}/Pages/profile.html`, { redirect: "manual" });
    assert.equal(profile.status, 302);
    const adminPage = await fetch(`${baseUrl}/Pages/admin.html`, { redirect: "manual" });
    assert.equal(adminPage.status, 302);
});

test("Netlify API health route is available through its function path", async () => {
    const response = await netlifyApiHandler({
        httpMethod: "GET",
        path: "/.netlify/functions/api/health",
        headers: {}
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(response.body), { status: "ok" });
});

test("worker registration requires a valid profile photo and clients do not", async () => {
    const missingPhoto = await register("worker", { image: undefined });
    assert.equal(missingPhoto.response.status, 400);
    assert.equal(missingPhoto.body.error, "A profile photo is required for worker accounts.");

    const invalidPhoto = await register("worker", { image: "not-an-image" });
    assert.equal(invalidPhoto.response.status, 400);

    const worker = await register("worker");
    assert.equal(worker.response.status, 201);
    assert.ok(worker.body.user.avatarUrl);
    const savedPhoto = server.database.prepare(
        "SELECT avatar_data, avatar_mime FROM users WHERE id = ?"
    ).get(worker.body.user.id);
    assert.ok(savedPhoto.avatar_data);
    assert.equal(savedPhoto.avatar_mime, "image/jpeg");

    const client = await register("client");
    assert.equal(client.response.status, 201);
    assert.equal(client.body.user.avatarUrl, null);
});

test("workers stay hidden until admin verification and approval", async () => {
    const worker = await register("worker");
    assert.equal(worker.response.status, 201);
    assert.match(worker.response.headers.get("set-cookie"), /HttpOnly/);
    const client = await register("client");
    assert.equal(client.response.status, 201);

    const search = await request("/api/workers?skill=tail&location=BRIK");
    assert.equal(search.response.status, 200);
    assert.equal(search.body.workers.length, 0);
    const pendingWorkerInbox = await request("/api/requests", authOptions(worker.cookie));
    assert.equal(pendingWorkerInbox.response.status, 403);

    const clientProfileAccess = await fetch(`${baseUrl}/Pages/profile.html`, {
        headers: { Cookie: client.cookie },
        redirect: "manual"
    });
    assert.equal(clientProfileAccess.status, 200);
    const workerProfileAccess = await fetch(`${baseUrl}/Pages/profile.html`, {
        headers: { Cookie: worker.cookie },
        redirect: "manual"
    });
    assert.equal(workerProfileAccess.status, 200);

    const clientCannotReview = await request("/api/admin/applications", authOptions(client.cookie));
    assert.equal(clientCannotReview.response.status, 403);

    const adminCookie = createAdmin();
    const ordinaryUserAdminPage = await fetch(`${baseUrl}/Pages/admin.html`, {
        headers: { Cookie: client.cookie },
        redirect: "manual"
    });
    assert.equal(ordinaryUserAdminPage.status, 302);
    const adminPage = await fetch(`${baseUrl}/Pages/admin.html`, {
        headers: { Cookie: adminCookie },
        redirect: "manual"
    });
    assert.equal(adminPage.status, 200);
    assert.match(adminPage.headers.get("cache-control"), /no-store/);
    const applications = await request("/api/admin/applications", authOptions(adminCookie));
    assert.equal(applications.response.status, 200);
    assert.equal(applications.body.applications.length, 1);
    assert.equal(applications.body.applications[0].phone, "+2201234567");
    const adminLogin = await request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            phone: "+2205550100",
            password: "administrator test password"
        })
    });
    assert.equal(adminLogin.body.user.role, "admin");

    const missingChecks = await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(adminCookie, "PATCH", { status: "approved", note: "Reviewed." }));
    assert.equal(missingChecks.response.status, 400);

    const approved = await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(adminCookie, "PATCH", {
            status: "approved",
            note: "Phone called and work sample reviewed.",
            phoneVerified: true,
            skillVerified: true
        }));
    assert.equal(approved.response.status, 200);

    const listedWorkers = await request("/api/workers?skill=tail&location=BRIK");
    assert.equal(listedWorkers.body.workers.length, 1);
    assert.equal(listedWorkers.body.workers[0].name, "A Worker");

    const created = await request("/api/requests", authOptions(client.cookie, "POST", {
        workerId: worker.body.user.id,
        message: "Can you repair a jacket this week?"
    }));
    assert.equal(created.response.status, 201);

    const workerInbox = await request("/api/requests", authOptions(worker.cookie));
    assert.equal(workerInbox.body.requests.length, 1);
    assert.equal(workerInbox.body.requests[0].contactPhone, "+2207654321");
    const clientInbox = await request("/api/requests", authOptions(client.cookie));
    assert.equal(clientInbox.body.requests[0].contactPhone, null);

    const forbiddenRequest = await request("/api/requests", authOptions(worker.cookie, "POST", {
        workerId: worker.body.user.id,
        message: "This should not be allowed."
    }));
    assert.equal(forbiddenRequest.response.status, 403);

    const forbiddenProfileUpdate = await request("/api/worker-profile", authOptions(client.cookie, "PUT", {
        name: "Not a worker",
        skill: "Carpenter",
        location: "Brikama"
    }));
    assert.equal(forbiddenProfileUpdate.response.status, 403);
    const adminCannotRequest = await request("/api/requests", authOptions(adminCookie));
    assert.equal(adminCannotRequest.response.status, 403);

    const updated = await request(`/api/requests/${created.body.requestId}`, authOptions(worker.cookie, "PATCH", {
        status: "accepted"
    }));
    assert.equal(updated.response.status, 200);
    const updatedClientInbox = await request("/api/requests", authOptions(client.cookie));
    assert.equal(updatedClientInbox.body.requests[0].status, "accepted");
});

test("notifications alert recipients, count by destination, and stay private", async () => {
    const adminCookie = createAdmin();
    const worker = await register("worker");
    const client = await register("client");
    await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(adminCookie, "PATCH", {
            status: "approved",
            note: "Verified worker and phone.",
            phoneVerified: true,
            skillVerified: true
        }));

    const applicationAlerts = await request("/api/notifications", authOptions(worker.cookie));
    assert.equal(applicationAlerts.body.unreadByDestination.profile, 1);
    const adminAlerts = await request("/api/notifications", authOptions(adminCookie));
    assert.equal(adminAlerts.body.unreadByDestination.admin, 1);
    const clientAlerts = await request("/api/notifications", authOptions(client.cookie));
    assert.equal(clientAlerts.body.unreadCount, 0);

    const created = await request("/api/requests", authOptions(client.cookie, "POST", {
        workerId: worker.body.user.id,
        message: "Can you repair a jacket this week?"
    }));
    const newRequestAlerts = await request("/api/notifications", authOptions(worker.cookie));
    assert.equal(newRequestAlerts.body.unreadByDestination.inbox, 1);
    assert.equal(newRequestAlerts.body.unreadByDestination.profile, 1);
    const requestAlert = newRequestAlerts.body.notifications.find(item => item.title === "New work request");
    assert.ok(requestAlert);

    await request(`/api/requests/${created.body.requestId}/messages`,
        authOptions(client.cookie, "POST", { message: "Are you available Friday?" }));
    const messageAlerts = await request("/api/notifications", authOptions(worker.cookie));
    assert.equal(messageAlerts.body.unreadByDestination.inbox, 2);
    const messageAlert = messageAlerts.body.notifications.find(item => item.title === "New message");
    assert.ok(messageAlert);

    const privateRead = await request(`/api/notifications/${requestAlert.id}/read`,
        authOptions(client.cookie, "POST", {}));
    assert.equal(privateRead.response.status, 404);
    const markedRead = await request(`/api/notifications/${requestAlert.id}/read`,
        authOptions(worker.cookie, "POST", {}));
    assert.equal(markedRead.response.status, 200);
    const readAll = await request("/api/notifications/read-all",
        authOptions(worker.cookie, "POST", {}));
    assert.equal(readAll.body.updated, 2);
    const cleared = await request("/api/notifications", authOptions(worker.cookie));
    assert.equal(cleared.body.unreadCount, 0);
});

test("login, profile updates, resubmission, duplicate registration, and logout work", async () => {
    const worker = await register("worker");
    const adminCookie = createAdmin();
    const duplicate = await register("worker");
    assert.equal(duplicate.response.status, 409);

    const login = await request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "+2201234567", password: "correct horse battery" })
    });
    assert.equal(login.response.status, 200);
    const loginCookie = login.response.headers.get("set-cookie").split(";")[0];

    const rejectApplication = await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(adminCookie, "PATCH", {
            status: "rejected",
            note: "Please provide a clearer service description."
        }));
    assert.equal(rejectApplication.response.status, 200);

    const update = await request("/api/worker-profile", authOptions(loginCookie, "PUT", {
        name: "Updated Worker",
        skill: "Carpenter",
        location: "Farato",
        description: "Furniture repairs",
        price: "D300"
    }));
    assert.equal(update.response.status, 200);
    assert.equal(update.body.user.workerProfile.skill, "Carpenter");
    assert.equal(update.body.user.workerProfile.applicationStatus, "pending");
    const hiddenAfterEdit = await request("/api/workers?skill=carpenter");
    assert.equal(hiddenAfterEdit.body.workers.length, 0);

    const adminApplications = await request("/api/admin/applications", authOptions(adminCookie));
    assert.equal(adminApplications.body.applications.length, 1);
    const approveResubmission = await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(adminCookie, "PATCH", {
            status: "approved",
            note: "Confirmed revised profile.",
            phoneVerified: true,
            skillVerified: true
        }));
    assert.equal(approveResubmission.response.status, 200);

    const logout = await request("/api/auth/logout", authOptions(loginCookie, "POST"));
    assert.equal(logout.response.status, 200);
    const session = await request("/api/session", authOptions(loginCookie));
    assert.equal(session.body.user, null);
    const authenticatedSession = await request("/api/session", authOptions(worker.cookie));
    assert.equal(authenticatedSession.body.user.role, "worker");

    const wrongPassword = await request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "+2201234567", password: "not the password" })
    });
    assert.equal(wrongPassword.response.status, 401);
    assert.equal(worker.response.status, 201);
});

test("profile photos are normalized and only shared with authorized viewers", async () => {
    const worker = await register("worker");
    const client = await register("client");
    const photo = await sharp({
        create: {
            width: 24,
            height: 32,
            channels: 3,
            background: { r: 90, g: 130, b: 180 }
        }
    }).jpeg().toBuffer();

    const workerUpload = await request("/api/profile-picture", {
        ...authOptions(worker.cookie, "POST", { image: photo.toString("base64") })
    });
    assert.equal(workerUpload.response.status, 200);
    const privateWorkerPhoto = await fetch(`${baseUrl}${workerUpload.body.avatarUrl}`, {
        headers: { Cookie: worker.cookie }
    });
    assert.equal(privateWorkerPhoto.status, 200);
    assert.equal(privateWorkerPhoto.headers.get("content-type"), "image/jpeg");
    const normalized = await sharp(Buffer.from(await privateWorkerPhoto.arrayBuffer())).metadata();
    assert.ok(normalized.width <= 512 && normalized.height <= 512);

    const unpublishedPhoto = await fetch(`${baseUrl}${workerUpload.body.avatarUrl}`);
    assert.equal(unpublishedPhoto.status, 404);

    const clientUpload = await request("/api/profile-picture", {
        ...authOptions(client.cookie, "POST", { image: photo.toString("base64") })
    });
    assert.equal(clientUpload.response.status, 200);
    const ownClientPhoto = await fetch(`${baseUrl}${clientUpload.body.avatarUrl}`, {
        headers: { Cookie: client.cookie }
    });
    assert.equal(ownClientPhoto.status, 200);
    const unrelatedClient = await register("client", { phone: "+2209876543" });
    const privateClientPhoto = await fetch(`${baseUrl}${clientUpload.body.avatarUrl}`, {
        headers: { Cookie: unrelatedClient.cookie }
    });
    assert.equal(privateClientPhoto.status, 404);

    const ownerCookie = createAdmin();
    const approval = await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(ownerCookie, "PATCH", {
            status: "approved",
            note: "Phone and work checked.",
            phoneVerified: true,
            skillVerified: true
        }));
    assert.equal(approval.response.status, 200);
    const publicWorkerPhoto = await fetch(`${baseUrl}${workerUpload.body.avatarUrl}`);
    assert.equal(publicWorkerPhoto.status, 200);

    const contactRequest = await request("/api/requests", authOptions(client.cookie, "POST", {
        workerId: worker.body.user.id,
        message: "Can you repair this item?"
    }));
    assert.equal(contactRequest.response.status, 201);
    const workerCanSeeClientPhoto = await fetch(`${baseUrl}${clientUpload.body.avatarUrl}`, {
        headers: { Cookie: worker.cookie }
    });
    assert.equal(workerCanSeeClientPhoto.status, 200);
    const workerInbox = await request("/api/requests", authOptions(worker.cookie));
    assert.equal(workerInbox.body.requests[0].contactAvatarUrl, clientUpload.body.avatarUrl);

    const removed = await request("/api/profile-picture", authOptions(client.cookie, "DELETE"));
    assert.equal(removed.response.status, 200);
    const removedPhoto = await fetch(`${baseUrl}${clientUpload.body.avatarUrl}`, {
        headers: { Cookie: worker.cookie }
    });
    assert.equal(removedPhoto.status, 404);

    const invalidImage = await request("/api/profile-picture", {
        ...authOptions(client.cookie, "POST", { image: Buffer.from("<svg/>").toString("base64") })
    });
    assert.equal(invalidImage.response.status, 400);
});

test("owners control minor admins and can delete worker accounts", async () => {
    const worker = await register("worker");
    const client = await register("client");
    const ownerCookie = createAdmin();

    const createdAdmin = await request("/api/admin/admins", authOptions(ownerCookie, "POST", {
        name: "Review Moderator",
        phone: "+2205550200",
        password: "temporary moderator password"
    }));
    assert.equal(createdAdmin.response.status, 201);
    assert.equal(createdAdmin.body.level, "moderator");

    const moderatorLogin = await request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            phone: "+2205550200",
            password: "temporary moderator password"
        })
    });
    assert.equal(moderatorLogin.response.status, 200);
    assert.equal(moderatorLogin.body.user.adminLevel, "moderator");
    const moderatorCookie = moderatorLogin.response.headers.get("set-cookie").split(";")[0];

    const moderatorCanReview = await request("/api/admin/applications", authOptions(moderatorCookie));
    assert.equal(moderatorCanReview.response.status, 200);
    const moderatorCannotManageAdmins = await request("/api/admin/admins", authOptions(moderatorCookie));
    assert.equal(moderatorCannotManageAdmins.response.status, 403);
    const moderatorCannotDeleteWorker = await request(`/api/admin/workers/${worker.body.user.id}`,
        authOptions(moderatorCookie, "DELETE"));
    assert.equal(moderatorCannotDeleteWorker.response.status, 403);

    const approval = await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(ownerCookie, "PATCH", {
            status: "approved",
            note: "Verified contact and work.",
            phoneVerified: true,
            skillVerified: true
        }));
    assert.equal(approval.response.status, 200);
    const contactRequest = await request("/api/requests", authOptions(client.cookie, "POST", {
        workerId: worker.body.user.id,
        message: "Please contact me about this job."
    }));
    assert.equal(contactRequest.response.status, 201);

    const deletedWorker = await request(`/api/admin/workers/${worker.body.user.id}`,
        authOptions(ownerCookie, "DELETE"));
    assert.equal(deletedWorker.response.status, 200);
    const search = await request("/api/workers");
    assert.equal(search.body.workers.length, 0);
    const clientInbox = await request("/api/requests", authOptions(client.cookie));
    assert.equal(clientInbox.body.requests.length, 0);

    const removedAdmin = await request(`/api/admin/admins/${createdAdmin.body.id}`,
        authOptions(ownerCookie, "DELETE"));
    assert.equal(removedAdmin.response.status, 200);
    const revokedSession = await request("/api/session", authOptions(moderatorCookie));
    assert.equal(revokedSession.body.user, null);
});

test("password recovery is owner-issued, expires, limits attempts, and invalidates sessions", async () => {
    const client = await register("client");
    const ownerCookie = createAdmin();
    const moderator = await request("/api/admin/admins", authOptions(ownerCookie, "POST", {
        name: "Recovery Moderator",
        phone: "+2205550200",
        password: "temporary moderator password"
    }));
    assert.equal(moderator.response.status, 201);
    const moderatorLogin = await request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            phone: "+2205550200",
            password: "temporary moderator password"
        })
    });
    const moderatorCookie = moderatorLogin.response.headers.get("set-cookie").split(";")[0];
    const forbiddenIssue = await request("/api/admin/password-resets",
        authOptions(moderatorCookie, "POST", { phone: "+2207654321" }));
    assert.equal(forbiddenIssue.response.status, 403);

    const issue = async () => request("/api/admin/password-resets",
        authOptions(ownerCookie, "POST", { phone: "+2207654321" }));
    let issued = await issue();
    assert.equal(issued.response.status, 201);
    assert.match(issued.body.recoveryCode, /^\d{8}$/);
    const stored = server.database.prepare(`
        SELECT code_salt, code_hash, expires_at, attempts
        FROM password_resets WHERE user_id = ?
    `).get(client.body.user.id);
    assert.notEqual(stored.code_hash, issued.body.recoveryCode);
    assert.equal(stored.attempts, 0);

    const wrongCode = issued.body.recoveryCode === "00000000" ? "00000001" : "00000000";
    let reset = await request("/api/auth/password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            phone: "+2207654321",
            code: wrongCode,
            newPassword: "a different secure password"
        })
    });
    assert.equal(reset.response.status, 400);
    assert.equal(server.database.prepare("SELECT attempts FROM password_resets WHERE user_id = ?")
        .get(client.body.user.id).attempts, 1);

    server.database.prepare("UPDATE password_resets SET expires_at = ? WHERE user_id = ?")
        .run(Date.now() - 1, client.body.user.id);
    reset = await request("/api/auth/password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            phone: "+2207654321",
            code: issued.body.recoveryCode,
            newPassword: "a different secure password"
        })
    });
    assert.equal(reset.response.status, 400);

    issued = await issue();
    for (let attempt = 0; attempt < 5; attempt += 1) {
        reset = await request("/api/auth/password-reset", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                phone: "+2207654321",
                code: wrongCode,
                newPassword: "a different secure password"
            })
        });
        assert.equal(reset.response.status, 400);
    }
    reset = await request("/api/auth/password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            phone: "+2207654321",
            code: issued.body.recoveryCode,
            newPassword: "a different secure password"
        })
    });
    assert.equal(reset.response.status, 400);

    issued = await issue();
    reset = await request("/api/auth/password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            phone: "+2207654321",
            code: issued.body.recoveryCode,
            newPassword: "a different secure password"
        })
    });
    assert.equal(reset.response.status, 200);
    assert.match(reset.response.headers.get("set-cookie"), /Max-Age=0/);
    const invalidatedSession = await request("/api/session", authOptions(client.cookie));
    assert.equal(invalidatedSession.body.user, null);

    const oldPasswordLogin = await request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "+2207654321", password: "correct horse battery" })
    });
    assert.equal(oldPasswordLogin.response.status, 401);
    const newPasswordLogin = await request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "+2207654321", password: "a different secure password" })
    });
    assert.equal(newPasswordLogin.response.status, 200);

    const reusedCode = await request("/api/auth/password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            phone: "+2207654321",
            code: issued.body.recoveryCode,
            newPassword: "another different secure password"
        })
    });
    assert.equal(reusedCode.response.status, 400);

    const clientCannotIssue = await request("/api/admin/password-resets",
        authOptions(newPasswordLogin.response.headers.get("set-cookie").split(";")[0],
            "POST", { phone: "+2207654321" }));
    assert.equal(clientCannotIssue.response.status, 403);

    issued = await issue();
    const concurrentResets = await Promise.all([
        request("/api/auth/password-reset", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                phone: "+2207654321",
                code: issued.body.recoveryCode,
                newPassword: "first concurrent password"
            })
        }),
        request("/api/auth/password-reset", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                phone: "+2207654321",
                code: issued.body.recoveryCode,
                newPassword: "second concurrent password"
            })
        })
    ]);
    assert.deepEqual(concurrentResets.map(result => result.response.status).sort(), [200, 400]);
    const firstConcurrentLogin = await request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "+2207654321", password: "first concurrent password" })
    });
    const secondConcurrentLogin = await request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "+2207654321", password: "second concurrent password" })
    });
    assert.deepEqual(
        [firstConcurrentLogin.response.status, secondConcurrentLogin.response.status].sort(),
        [200, 401]
    );
});

test("customer care stores service suggestions and feedback for admin review", async () => {
    const invalidSuggestion = await request("/api/customer-care", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Test Visitor",
            phone: "+2201234567",
            category: "missing_service",
            message: "Please add this service."
        })

    });
    assert.equal(invalidSuggestion.response.status, 400);

    const suggestion = await request("/api/customer-care", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Test Visitor",
            phone: "+220 123-4567",
            category: "missing_service",
            skill: "Hair braiding",
            location: "Farato",
            message: "Please add this skill and location."
        })
    });
    assert.equal(suggestion.response.status, 201);
    assert.equal(suggestion.body.status, "new");

    const feedback = await request("/api/customer-care", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Another Visitor",
            phone: "+2207654321",
            category: "feedback",
            skill: "",
            location: "",
            message: "The service was easy to use."
        })
    });
    assert.equal(feedback.response.status, 201);

    const anonymousRead = await request("/api/admin/customer-care");
    assert.equal(anonymousRead.response.status, 401);
    const client = await register("client");
    const clientRead = await request("/api/admin/customer-care", authOptions(client.cookie));
    assert.equal(clientRead.response.status, 403);

    const ownerCookie = createAdmin();
    const dashboard = await request("/api/admin/customer-care", authOptions(ownerCookie));
    assert.equal(dashboard.response.status, 200);
    assert.equal(dashboard.body.submissions.length, 2);
    const requestedSkill = dashboard.body.submissions.find(item => item.id === suggestion.body.id);
    assert.equal(requestedSkill.name, "Test Visitor");
    assert.equal(requestedSkill.phone, "+2201234567");
    assert.equal(requestedSkill.skill, "Hair braiding");
    assert.equal(requestedSkill.location, "Farato");
    assert.equal(requestedSkill.status, "new");

    const reviewed = await request(`/api/admin/customer-care/${suggestion.body.id}`,
        authOptions(ownerCookie, "PATCH", { status: "reviewed" }));
    assert.equal(reviewed.response.status, 200);
    assert.equal(reviewed.body.status, "reviewed");
    const updatedDashboard = await request("/api/admin/customer-care", authOptions(ownerCookie));
    const updatedSuggestion = updatedDashboard.body.submissions.find(item => item.id === suggestion.body.id);
    assert.equal(updatedSuggestion.status, "reviewed");
    assert.ok(updatedSuggestion.reviewedAt);

    const invalidStatus = await request(`/api/admin/customer-care/${feedback.body.id}`,
        authOptions(ownerCookie, "PATCH", { status: "closed" }));
    assert.equal(invalidStatus.response.status, 400);


});

test("worker profiles support a two-photo portfolio, trusted comments, and phone-free public details", async () => {
    const worker = await register("worker");
    const client = await register("client");
    const adminCookie = createAdmin();
    const approved = await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(adminCookie, "PATCH", {
            status: "approved",
            note: "Verified worker and phone.",
            phoneVerified: true,
            skillVerified: true
        }));
    assert.equal(approved.response.status, 200);
    const contact = await request("/api/requests", authOptions(client.cookie, "POST", {
        workerId: worker.body.user.id,
        message: "Can you tailor a jacket this week?"
    }));
    assert.equal(contact.response.status, 201);

    const image = await sharp({
        create: { width: 8, height: 8, channels: 3, background: "#cc8844" }
    }).jpeg().toBuffer();
    const photo = { image: image.toString("base64"), caption: "A repaired jacket." };
    const firstPhoto = await request("/api/worker-portfolio",
        authOptions(worker.cookie, "POST", photo));
    const secondPhoto = await request("/api/worker-portfolio",
        authOptions(worker.cookie, "POST", { ...photo, caption: "A tailored shirt." }));
    const thirdPhoto = await request("/api/worker-portfolio",
        authOptions(worker.cookie, "POST", photo));
    assert.equal(firstPhoto.response.status, 201);
    assert.equal(secondPhoto.response.status, 201);
    assert.equal(thirdPhoto.response.status, 409);

    const publicProfile = await request(`/api/workers/${worker.body.user.id}`);
    assert.equal(publicProfile.response.status, 200);
    assert.equal(Object.hasOwn(publicProfile.body.worker, "phone"), false);
    assert.equal(publicProfile.body.worker.photos.length, 2);
    assert.match(publicProfile.body.worker.photos[0].imageData, /^[A-Za-z0-9+/]+=*$/);

    const comment = await request(`/api/portfolio/${firstPhoto.body.id}/comments`,
        authOptions(client.cookie, "POST", { comment: "Great work!" }));
    assert.equal(comment.response.status, 201);
    const otherClient = await register("client", { phone: "+2207654322" });
    const forbiddenComment = await request(`/api/portfolio/${firstPhoto.body.id}/comments`,
        authOptions(otherClient.cookie, "POST", { comment: "Not allowed yet." }));
    assert.equal(forbiddenComment.response.status, 403);

    const deleted = await request(`/api/worker-portfolio/${firstPhoto.body.id}`,
        authOptions(worker.cookie, "DELETE"));
    assert.equal(deleted.response.status, 200);
    const afterDelete = await request(`/api/workers/${worker.body.user.id}`);
    assert.equal(afterDelete.body.worker.photos.length, 1);
    assert.equal(afterDelete.body.worker.photos[0].caption, "A tailored shirt.");
});

test("request conversations accept text and voice notes, and only participants or admins can read them", async () => {
    const worker = await register("worker");
    const client = await register("client");
    const adminCookie = createAdmin();
    await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(adminCookie, "PATCH", {
            status: "approved",
            note: "Verified worker and phone.",
            phoneVerified: true,
            skillVerified: true
        }));
    const created = await request("/api/requests", authOptions(client.cookie, "POST", {
        workerId: worker.body.user.id,
        message: "Can you repair a jacket this week?"
    }));
    const sentMessage = await request(`/api/requests/${created.body.requestId}/messages`,
        authOptions(client.cookie, "POST", { message: "What day are you available?" }));
    assert.equal(sentMessage.response.status, 201);
    const sentVoice = await request(`/api/requests/${created.body.requestId}/messages`,
        authOptions(worker.cookie, "POST", { audioData: Buffer.from("voice").toString("base64"), audioMime: "audio/webm" }));
    assert.equal(sentVoice.response.status, 201);

    const clientMessages = await request(`/api/requests/${created.body.requestId}/messages`,
        authOptions(client.cookie));
    assert.equal(clientMessages.body.messages.length, 2);
    assert.equal(clientMessages.body.messages[0].message, "What day are you available?");
    assert.equal(clientMessages.body.messages[1].audioMime, "audio/webm");
    assert.match(clientMessages.body.messages[1].audioUrl, /^\/api\/messages\/\d+\/audio$/);
    const voiceNote = await request(clientMessages.body.messages[1].audioUrl, authOptions(client.cookie));
    assert.equal(voiceNote.response.status, 200);
    assert.equal(voiceNote.response.headers.get("content-type"), "audio/webm");
    const otherClient = await register("client", { phone: "+2207654322" });
    const forbidden = await request(`/api/requests/${created.body.requestId}/messages`,
        authOptions(otherClient.cookie));
    assert.equal(forbidden.response.status, 404);
    const forbiddenVoice = await request(clientMessages.body.messages[1].audioUrl,
        authOptions(otherClient.cookie));
    assert.equal(forbiddenVoice.response.status, 404);
    const adminMessages = await request("/api/admin/conversations", authOptions(adminCookie));
    assert.equal(adminMessages.response.status, 200);
    assert.equal(adminMessages.body.messages.length, 2);
    const adminVoice = adminMessages.body.messages.find(message => message.audioMime === "audio/webm");
    assert.ok(adminVoice.audioUrl);
    const adminAudio = await request(adminVoice.audioUrl, authOptions(adminCookie));
    assert.equal(adminAudio.response.status, 200);
});

test("only a client can leave one rating after a worker closes a request", async () => {
    const worker = await register("worker");
    const client = await register("client");
    const adminCookie = createAdmin();
    await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(adminCookie, "PATCH", {
            status: "approved",
            note: "Verified worker and phone.",
            phoneVerified: true,
            skillVerified: true
        }));
    const created = await request("/api/requests", authOptions(client.cookie, "POST", {
        workerId: worker.body.user.id,
        message: "Can you repair a jacket this week?"
    }));
    const earlyRating = await request(`/api/requests/${created.body.requestId}/review`,
        authOptions(client.cookie, "POST", { rating: 5, feedback: "Good work." }));
    assert.equal(earlyRating.response.status, 409);
    await request(`/api/requests/${created.body.requestId}`,
        authOptions(worker.cookie, "PATCH", { status: "accepted" }));
    const closed = await request(`/api/requests/${created.body.requestId}`,
        authOptions(worker.cookie, "PATCH", { status: "closed" }));
    assert.equal(closed.response.status, 200);
    const rating = await request(`/api/requests/${created.body.requestId}/review`,
        authOptions(client.cookie, "POST", { rating: 5, feedback: "Good work." }));
    assert.equal(rating.response.status, 201);
    const duplicate = await request(`/api/requests/${created.body.requestId}/review`,
        authOptions(client.cookie, "POST", { rating: 4, feedback: "Still good." }));
    assert.equal(duplicate.response.status, 409);

    const profile = await request(`/api/workers/${worker.body.user.id}`);
    assert.equal(profile.body.worker.averageRating, 5);
    assert.equal(profile.body.worker.reviewCount, 1);
    assert.equal(profile.body.worker.reviews[0].feedback, "Good work.");
});

test("owner referrals count visits and sign-ups and preserve the promoter identity", async () => {
    const client = await register("client");
    const adminCookie = createAdmin();
    const created = await request("/api/admin/referrals", authOptions(adminCookie, "POST", {
        promoterName: "Awa Promoter",
        promoterPhone: "+2205550101"
    }));
    assert.equal(created.response.status, 201);
    assert.match(created.body.shareUrl, /ref=/);
    const visit = await request(`/api/referrals/${created.body.code}/visit`, { method: "POST" });
    assert.equal(visit.response.status, 200);
    const signup = await register("client", {
        phone: "+2207654322",
        referralCode: created.body.code
    });
    assert.equal(signup.response.status, 201);

    const metrics = await request("/api/admin/referrals", authOptions(adminCookie));
    assert.equal(metrics.response.status, 200);
    assert.deepEqual({
        name: metrics.body.referrals[0].promoterName,
        phone: metrics.body.referrals[0].promoterPhone,
        visits: metrics.body.referrals[0].visits,
        signups: metrics.body.referrals[0].signups
    }, {
        name: "Awa Promoter",
        phone: "+2205550101",
        visits: 1,
        signups: 1
    });
    const forbidden = await request("/api/admin/referrals", authOptions(client.cookie));
    assert.equal(forbidden.response.status, 403);
});

test("owner admins can create, replace, and revoke shareable portfolio demo links", async () => {
    const anonymousStatus = await request("/api/admin/portfolio-demo");
    assert.equal(anonymousStatus.response.status, 401);
    const client = await register("client");
    const clientStatus = await request("/api/admin/portfolio-demo", authOptions(client.cookie));
    assert.equal(clientStatus.response.status, 403);

    const ownerCookie = createAdmin();
    const initialStatus = await request("/api/admin/portfolio-demo", authOptions(ownerCookie));
    assert.equal(initialStatus.response.status, 200);
    assert.equal(initialStatus.body.active, false);
    const directPage = await request("/Pages/demo.html");
    assert.equal(directPage.response.status, 404);
    const encodedDirectPage = await request("/Pages/%64emo.html");
    assert.equal(encodedDirectPage.response.status, 404);
    const invalidLink = await request("/portfolio-demo?key=invalid");
    assert.equal(invalidLink.response.status, 404);

    const firstLink = await request("/api/admin/portfolio-demo",
        authOptions(ownerCookie, "POST", {}));
    assert.equal(firstLink.response.status, 201);
    assert.match(firstLink.body.shareUrl, /^\/portfolio-demo\?key=[A-Za-z0-9_-]{43}$/);
    const validation = await request(`/api/portfolio-demo/validate${firstLink.body.shareUrl.slice("/portfolio-demo".length)}`);
    assert.equal(validation.response.status, 200);
    assert.equal(validation.body.valid, true);
    const firstDemo = await request(firstLink.body.shareUrl);
    assert.equal(firstDemo.response.status, 200);
    assert.match(firstDemo.body, /Find skilled people/);
    assert.match(firstDemo.body, /<body id="demo-top" class="demo-page" hidden>/);
    assert.equal(firstDemo.response.headers.get("cache-control"), "no-store");
    assert.equal(firstDemo.response.headers.get("referrer-policy"), "no-referrer");

    const secondLink = await request("/api/admin/portfolio-demo",
        authOptions(ownerCookie, "POST", {}));
    assert.equal(secondLink.response.status, 201);
    assert.equal((await request(firstLink.body.shareUrl)).response.status, 404);
    assert.equal((await request(secondLink.body.shareUrl)).response.status, 200);

    const revoked = await request("/api/admin/portfolio-demo",
        authOptions(ownerCookie, "DELETE"));
    assert.equal(revoked.response.status, 200);
    assert.equal((await request(secondLink.body.shareUrl)).response.status, 404);
    const revokedValidation = await request(
        `/api/portfolio-demo/validate${secondLink.body.shareUrl.slice("/portfolio-demo".length)}`);
    assert.equal(revokedValidation.response.status, 404);
    const finalStatus = await request("/api/admin/portfolio-demo", authOptions(ownerCookie));
    assert.equal(finalStatus.body.active, false);
});

test("startup waives legacy unpaid fees and removes saved checkout links", () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "gamskills-no-platform-fees-"));
    const databasePath = path.join(tempDirectory, "legacy.sqlite");
    let app;
    try {
        app = createAppServer({ databasePath });
        const client = app.database.prepare(`
            INSERT INTO users (name, phone, password_salt, password_hash, role, created_at)
            VALUES ('Client', '+2205550111', 'salt', 'hash', 'client', ?)
        `).run(Date.now());
        const worker = app.database.prepare(`
            INSERT INTO users (name, phone, password_salt, password_hash, role, created_at)
            VALUES ('Worker', '+2205550112', 'salt', 'hash', 'worker', ?)
        `).run(Date.now());
        const requestId = app.database.prepare(`
            INSERT INTO contact_requests (client_id, worker_id, message, created_at)
            VALUES (?, ?, 'Legacy agreement', ?)
        `).run(client.lastInsertRowid, worker.lastInsertRowid, Date.now()).lastInsertRowid;
        app.database.prepare(`
            INSERT INTO work_agreements (
                request_id, client_id, worker_id, amount_gmd, scope, status,
                fee_status, fee_wave_checkout_id, fee_wave_launch_url, commission_gmd,
                created_at, updated_at
            ) VALUES (?, ?, ?, 1000, 'Legacy job', 'released', 'due',
                'old-checkout', 'https://pay.example/old', 100, ?, ?)
        `).run(requestId, client.lastInsertRowid, worker.lastInsertRowid, Date.now(), Date.now());
        app.database.close();
        app = createAppServer({ databasePath });
        const legacyAgreement = app.database.prepare(`
            SELECT fee_status, fee_wave_checkout_id, fee_wave_launch_url, commission_gmd
            FROM work_agreements WHERE request_id = ?
        `).get(requestId);
        assert.equal(legacyAgreement.fee_status, "waived");
        assert.equal(legacyAgreement.fee_wave_checkout_id, null);
        assert.equal(legacyAgreement.fee_wave_launch_url, null);
        assert.equal(legacyAgreement.commission_gmd, 0);
    } finally {
        if (app) app.database.close();
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test("workers receive the full direct job payment and GamSkills charges no platform fee", async () => {
    const worker = await register("worker");
    const client = await register("client");
    const adminCookie = createAdmin();
    await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(adminCookie, "PATCH", {
            status: "approved",
            note: "Verified worker and phone.",
            phoneVerified: true,
            skillVerified: true
        }));
    const createdRequest = await request("/api/requests", authOptions(client.cookie, "POST", {
        workerId: worker.body.user.id,
        message: "Please repair my jacket."
    }));
    await request(`/api/requests/${createdRequest.body.requestId}`,
        authOptions(worker.cookie, "PATCH", { status: "accepted" }));
    const offer = await request(`/api/requests/${createdRequest.body.requestId}/agreement`,
        authOptions(worker.cookie, "POST", { amountGmd: 1001, scope: "Repair the jacket lining." }));
    assert.equal(offer.response.status, 201);
    await request(`/api/agreements/${offer.body.agreementId}/accept`,
        authOptions(client.cookie, "POST", {}));
    const agreedDetails = await request(`/api/agreements/${offer.body.agreementId}`,
        authOptions(client.cookie));
    assert.equal(agreedDetails.body.agreement.workerPaymentPhone, worker.body.user.phone);
    const agreedRequest = await request("/api/requests", authOptions(client.cookie));
    assert.equal(agreedRequest.body.requests[0].workerPaymentPhone, worker.body.user.phone);
    const started = await request(`/api/agreements/${offer.body.agreementId}/start`,
        authOptions(worker.cookie, "POST", {}));
    assert.equal(started.response.status, 200);

    const image = await sharp({
        create: { width: 8, height: 8, channels: 3, background: "#cc8844" }
    }).jpeg().toBuffer();
    const beforePhoto = await request(`/api/agreements/${offer.body.agreementId}/evidence`,
        authOptions(worker.cookie, "POST", {
            kind: "before",
            image: image.toString("base64"),
            caption: "Before"
        }));
    assert.equal(beforePhoto.response.status, 201);
    const afterPhoto = await request(`/api/agreements/${offer.body.agreementId}/evidence`,
        authOptions(worker.cookie, "POST", {
            kind: "after",
            image: image.toString("base64"),
            caption: "After"
        }));
    assert.equal(afterPhoto.response.status, 201);
    const submitted = await request(`/api/agreements/${offer.body.agreementId}`, authOptions(client.cookie));
    assert.equal(submitted.body.agreement.status, "submitted");
    assert.deepEqual(submitted.body.agreement.evidence.map(photo => photo.kind).sort(), ["after", "before"]);
    const evidenceImage = await request(submitted.body.agreement.evidence[0].imageUrl, authOptions(client.cookie));
    assert.equal(evidenceImage.response.status, 200);

    const unconfirmedApproval = await request(`/api/agreements/${offer.body.agreementId}/approve`,
        authOptions(client.cookie, "POST", {}));
    assert.equal(unconfirmedApproval.response.status, 409);
    const earlyConfirmation = await request(`/api/agreements/${offer.body.agreementId}/payment-received`,
        authOptions(worker.cookie, "POST", {}));
    assert.equal(earlyConfirmation.response.status, 409);
    const paymentReport = await request(`/api/agreements/${offer.body.agreementId}/payment-sent`,
        authOptions(client.cookie, "POST", { paymentReference: "MOMO-REF-1001" }));
    assert.equal(paymentReport.response.status, 200);
    const confirmedPayment = await request(`/api/agreements/${offer.body.agreementId}/payment-received`,
        authOptions(worker.cookie, "POST", {}));
    assert.equal(confirmedPayment.response.status, 200);
    const approved = await request(`/api/agreements/${offer.body.agreementId}/approve`,
        authOptions(client.cookie, "POST", {}));
    assert.deepEqual(approved.body, { status: "released" });
    const completedAgreement = await request(`/api/agreements/${offer.body.agreementId}`,
        authOptions(client.cookie));
    assert.equal(completedAgreement.body.agreement.status, "released");
    assert.equal(completedAgreement.body.agreement.amountGmd, 1001);
    assert.equal(Object.hasOwn(completedAgreement.body.agreement, "commissionGmd"), false);
    assert.equal(Object.hasOwn(completedAgreement.body.agreement, "feeStatus"), false);
    const storedAgreement = server.database.prepare(`
        SELECT commission_gmd, fee_status FROM work_agreements WHERE id = ?
    `).get(offer.body.agreementId);
    assert.equal(storedAgreement.commission_gmd, 0);
    assert.equal(storedAgreement.fee_status, "not_due");
    const adminAgreements = await request("/api/admin/agreements", authOptions(adminCookie));
    assert.equal(Object.hasOwn(adminAgreements.body.agreements[0], "feeGmd"), false);
    assert.equal(Object.hasOwn(adminAgreements.body.agreements[0], "feeStatus"), false);
    const noWallet = await request("/api/wallet", authOptions(worker.cookie));
    assert.equal(noWallet.response.status, 404);
    assert.equal(server.database.prepare(`
        SELECT COUNT(*) AS count FROM sqlite_master
        WHERE type = 'table' AND name = 'wallet_ledger'
    `).get().count, 0);

    const feeCheckout = await request(`/api/agreements/${offer.body.agreementId}/fee-checkout`,
        authOptions(client.cookie, "POST", {}));
    assert.equal(feeCheckout.response.status, 404);
    const noWorkerPhone = await request(`/api/agreements/${offer.body.agreementId}`,
        authOptions(worker.cookie));
    assert.equal(noWorkerPhone.body.agreement.workerPaymentPhone, null);
});

test("admins can close disputes without implying a job-payment refund", async () => {
    const worker = await register("worker");
    const client = await register("client");
    const adminCookie = createAdmin();
    await request(`/api/admin/applications/${worker.body.user.id}`,
        authOptions(adminCookie, "PATCH", {
            status: "approved",
            note: "Verified worker and phone.",
            phoneVerified: true,
            skillVerified: true
        }));
    const createdRequest = await request("/api/requests", authOptions(client.cookie, "POST", {
        workerId: worker.body.user.id,
        message: "Please repair my jacket."
    }));
    await request(`/api/requests/${createdRequest.body.requestId}`,
        authOptions(worker.cookie, "PATCH", { status: "accepted" }));
    const offer = await request(`/api/requests/${createdRequest.body.requestId}/agreement`,
        authOptions(worker.cookie, "POST", { amountGmd: 1000, scope: "Repair the jacket lining." }));
    await request(`/api/agreements/${offer.body.agreementId}/accept`,
        authOptions(client.cookie, "POST", {}));
    await request(`/api/agreements/${offer.body.agreementId}/start`,
        authOptions(worker.cookie, "POST", {}));
    const disputed = await request(`/api/agreements/${offer.body.agreementId}/dispute`,
        authOptions(client.cookie, "POST", { reason: "The worker did not arrive." }));
    assert.equal(disputed.response.status, 200);
    const resolution = await request(`/api/admin/agreements/${offer.body.agreementId}`,
        authOptions(adminCookie, "PATCH", {
            resolution: "close"
        }));
    assert.equal(resolution.body.status, "closed");
    const agreement = await request(`/api/agreements/${offer.body.agreementId}`, authOptions(client.cookie));
    assert.equal(agreement.body.agreement.status, "closed");
    assert.equal(Object.hasOwn(agreement.body.agreement, "commissionGmd"), false);
    assert.equal(Object.hasOwn(agreement.body.agreement, "feeStatus"), false);
    const requestList = await request("/api/requests", authOptions(client.cookie));
    assert.equal(requestList.body.requests[0].agreement.status, "closed");
});
