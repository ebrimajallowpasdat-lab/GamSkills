"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { after, before, beforeEach, test } = require("node:test");
const { createAppServer } = require("../server");
const { handler: netlifyApiHandler } = require("../netlify/functions/api");
const sharp = require("sharp");

let server;
let baseUrl;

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
            price: "D200"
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
