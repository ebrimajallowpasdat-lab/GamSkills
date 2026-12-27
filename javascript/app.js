"use strict";

let activeUser = null;

async function apiRequest(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body) headers.set("Content-Type", "application/json");
    const response = await fetch(url, {
        ...options,
        headers,
        credentials: "same-origin"
    });
    const responseText = await response.text();
    let result = {};
    if (responseText) {
        try {
            result = JSON.parse(responseText);
        } catch {
            throw new Error(`The server returned an invalid response (${response.status}).`);
        }
    }
    if (!response.ok) throw new Error(result.error || `The request failed (${response.status}).`);
    return result;
}

function setMessage(element, text, isError = false) {
    if (!element) return;
    element.textContent = text;
    element.classList.toggle("error-message", isError);
}

function addTextElement(parent, tag, text, className) {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    parent.append(element);
    return element;
}

function makeLink(text, href) {
    const link = document.createElement("a");
    link.textContent = text;
    link.href = href;
    return link;
}

function renderWorkers(workers) {
    const list = document.getElementById("worker-list");
    if (!list) return;
    list.replaceChildren();
    if (!workers.length) {
        addTextElement(list, "p", "No worker profiles match this search yet.", "empty-state");
        const signup = makeLink("Create a worker profile", "/Pages/signup.html");
        signup.className = "button-link";
        list.append(signup);
        return;
    }

    for (const worker of workers) {
        const card = document.createElement("article");
        card.className = "worker-box";
        const image = document.createElement("img");
        image.src = worker.avatarUrl || "/images/logo.webp";
        image.alt = worker.avatarUrl ? `${worker.name}'s profile photo` : "";
        card.append(image);
        const details = document.createElement("div");
        details.className = "worker-info";
        addTextElement(details, "h2", worker.name);
        addTextElement(details, "p", `${worker.skill} · ${worker.location}`);
        if (worker.description) addTextElement(details, "p", worker.description);
        if (worker.price) addTextElement(details, "p", worker.price, "price");

        if (activeUser && activeUser.role === "client") {
            const contactButton = document.createElement("button");
            contactButton.type = "button";
            contactButton.className = "wa-btn";
            contactButton.textContent = "Contact worker";
            contactButton.addEventListener("click", () => openContactDialog(worker));
            details.append(contactButton);
        } else if (!activeUser) {
            details.append(makeLink("Log in to contact", "/Pages/login_form.html"));
        } else if (activeUser.id !== worker.id) {
            addTextElement(details, "p", "Sign in with a client account to contact workers.", "muted-text");
        } else {
            addTextElement(details, "p", "This is your worker profile.", "muted-text");
        }
        card.append(details);
        list.append(card);
    }
}

async function loadWorkers() {
    const skill = document.getElementById("select-skill")?.value || "";
    const location = document.getElementById("search-skills")?.value.trim() || "";
    const query = new URLSearchParams();
    if (skill) query.set("skill", skill);
    if (location) query.set("location", location);
    const list = document.getElementById("worker-list");
    const status = document.getElementById("page-message");
    if (list) list.replaceChildren();
    setMessage(status, "Loading workers...");
    try {
        const result = await apiRequest(`/api/workers?${query}`);
        renderWorkers(result.workers);
        setMessage(status, "");
    } catch (error) {
        setMessage(status, error.message, true);
    }
}

function openContactDialog(worker) {
    document.getElementById("request-worker-name").textContent = worker.name;
    document.getElementById("request-worker-id").value = worker.id;
    document.getElementById("request-message").value = "";
    setMessage(document.getElementById("contact-message"), "");
    document.getElementById("request-dialog").showModal();
}

async function loadSession() {
    const result = await apiRequest("/api/session");
    activeUser = result.user;

    const rolePopup = document.getElementById("rolepopup");
    if (rolePopup && !activeUser) {
        rolePopup.hidden = false;
        rolePopup.style.display = "flex";
    }

    const loginLink = document.getElementById("login-link");
    const signupLink = document.getElementById("signup-link");
    const workerSignupLink = document.getElementById("worker-signup-link");
    const accountName = document.getElementById("account-name");
    const logoutButton = document.getElementById("logout-button");
    const inboxLink = document.getElementById("inbox-link");
    const profileLink = document.getElementById("profile-link");
    const inboxProfileLink = document.getElementById("inbox-profile-link");
    const profileInboxLink = document.getElementById("profile-inbox-link");
    const adminLink = document.getElementById("admin-link");
    const inboxAdminLink = document.getElementById("inbox-admin-link");
    const reviewNotice = document.getElementById("worker-review-notice");

    if (activeUser) {
        if (loginLink) loginLink.hidden = true;
        if (signupLink) signupLink.hidden = true;
        if (workerSignupLink) workerSignupLink.hidden = true;
        if (accountName) {
            accountName.textContent = `Hello, ${activeUser.name}`;
            accountName.hidden = false;
        }
        if (logoutButton) logoutButton.hidden = false;
        if (inboxLink) {
            inboxLink.hidden = activeUser.role === "admin" ||
                (activeUser.role === "worker" && activeUser.workerProfile.applicationStatus !== "approved");
        }
        if (profileLink) profileLink.hidden = activeUser.role === "admin";
        if (inboxProfileLink) {
            inboxProfileLink.hidden = activeUser.role === "admin" ||
                (activeUser.role === "worker" && activeUser.workerProfile.applicationStatus !== "approved");
        }
        if (profileInboxLink) {
            profileInboxLink.hidden = activeUser.role === "admin" ||
                (activeUser.role === "worker" && activeUser.workerProfile.applicationStatus !== "approved");
        }
        const profileLabel = document.getElementById("profile-link-label");
        if (profileLabel) profileLabel.textContent = activeUser.role === "client" ? "Account" : "Profile";
        const inboxProfileLabel = document.getElementById("inbox-profile-label");
        if (inboxProfileLabel) inboxProfileLabel.textContent = activeUser.role === "client" ? "Account" : "Profile";
        if (adminLink) adminLink.hidden = activeUser.role !== "admin";
        if (inboxAdminLink) inboxAdminLink.hidden = activeUser.role !== "admin";
        if (reviewNotice && activeUser.role === "worker" &&
            activeUser.workerProfile.applicationStatus !== "approved") {
            reviewNotice.hidden = false;
            const statusText = activeUser.workerProfile.applicationStatus === "rejected"
                ? `Your application needs changes. Admin note: ${activeUser.workerProfile.reviewNote || "Please update your profile."}`
                : "Your worker application is awaiting admin verification. It will not appear in search until approved.";
            reviewNotice.append(document.createTextNode(statusText + " "));
            reviewNotice.append(makeLink("View your application", "/Pages/profile.html"));
        }
    } else {
        if (loginLink) loginLink.hidden = false;
        if (signupLink) signupLink.hidden = false;
        if (workerSignupLink) workerSignupLink.hidden = false;
        if (logoutButton) logoutButton.hidden = true;
        if (inboxLink) inboxLink.hidden = true;
        if (profileLink) profileLink.hidden = true;
        if (inboxProfileLink) inboxProfileLink.hidden = true;
        if (profileInboxLink) profileInboxLink.hidden = true;
        if (adminLink) adminLink.hidden = true;
        if (inboxAdminLink) inboxAdminLink.hidden = true;
    }
}

function bindRegisterForm() {
    const form = document.getElementById("register-form");
    if (!form) return;
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const fields = new FormData(form);
        const password = fields.get("password");
        const confirmPassword = fields.get("confirmPassword");
        const message = form.querySelector(".form-message");
        if (password !== confirmPassword) {
            setMessage(message, "The passwords do not match.", true);
            return;
        }
        const body = Object.fromEntries(fields.entries());
        delete body.confirmPassword;
        body.role = form.dataset.role;
        setMessage(message, "Creating your account...");
        try {
            await apiRequest("/api/auth/register", {
                method: "POST",
                body: JSON.stringify(body)
            });
            window.location.assign("/index.html");
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
}

function bindLoginForm() {
    const form = document.getElementById("login-form");
    if (!form) return;
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const message = form.querySelector(".form-message");
        const fields = Object.fromEntries(new FormData(form).entries());
        setMessage(message, "Signing in...");
        try {
            await apiRequest("/api/auth/login", {
                method: "POST",
                body: JSON.stringify(fields)
            });
            window.location.assign("/index.html");
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
}

function bindContactForm() {
    const form = document.getElementById("contact-form");
    if (!form) return;
    document.getElementById("cancel-request").addEventListener("click", () => {
        document.getElementById("request-dialog").close();
    });
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const message = document.getElementById("contact-message");
        setMessage(message, "Sending request...");
        try {
            await apiRequest("/api/requests", {
                method: "POST",
                body: JSON.stringify({
                    workerId: Number(document.getElementById("request-worker-id").value),
                    message: document.getElementById("request-message").value.trim()
                })
            });
            document.getElementById("request-dialog").close();
            window.location.assign("/Pages/inbox.html");
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
}

function bindCustomerCareForm() {
    const form = document.getElementById("customer-care-form");
    if (!form) return;
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const message = form.querySelector(".form-message");
        const fields = Object.fromEntries(new FormData(form).entries());
        fields.name = fields.name.trim();
        fields.phone = fields.phone.trim();
        fields.skill = fields.skill.trim();
        fields.location = fields.location.trim();
        fields.message = fields.message.trim();
        if (fields.category === "missing_service" && !fields.skill && !fields.location) {
            setMessage(message, "Enter a missing skill, a location, or both.", true);
            return;
        }
        setMessage(message, "Sending your message...");
        try {
            await apiRequest("/api/customer-care", {
                method: "POST",
                body: JSON.stringify(fields)
            });
            form.reset();
            setMessage(message, "Thank you. Your message has been saved for customer care review.");
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
}

async function loadProfile() {
    if (!document.getElementById("avatar-form")) return;
    if (!activeUser || (activeUser.role !== "worker" && activeUser.role !== "client")) {
        window.location.replace("/index.html");
        return;
    }
    const avatar = document.getElementById("avatar-preview");
    const avatarPlaceholder = document.getElementById("avatar-placeholder");
    const removeAvatarButton = document.getElementById("remove-avatar");
    if (activeUser.avatarUrl) {
        avatar.src = activeUser.avatarUrl;
        avatar.hidden = false;
        avatarPlaceholder.hidden = true;
        removeAvatarButton.hidden = false;
    }
    const workerFields = document.getElementById("worker-profile-fields");
    if (activeUser.role !== "worker") {
        workerFields.hidden = true;
        return;
    }
    workerFields.hidden = false;
    const profile = activeUser.workerProfile;
    const applicationStatus = document.getElementById("application-status");
    if (profile.applicationStatus === "pending") {
        setMessage(applicationStatus, "Application pending review. This profile is not visible to clients yet.");
    } else if (profile.applicationStatus === "rejected") {
        setMessage(applicationStatus,
            `Application needs changes. Admin note: ${profile.reviewNote || "Update your details and resubmit."}`,
            true);
    } else {
        setMessage(applicationStatus, "Your profile is approved and visible to clients.");
    }
    document.getElementById("profile-name").value = activeUser.name;
    document.getElementById("profile-skill").value = profile.skill;
    document.getElementById("profile-location").value = profile.location;
    document.getElementById("profile-description").value = profile.description;
    document.getElementById("profile-price").value = profile.price;

    const form = document.getElementById("profile-form");
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const message = form.querySelector(".form-message");
        setMessage(message, "Saving your profile...");
        try {
            const fields = Object.fromEntries(new FormData(form).entries());
            const result = await apiRequest("/api/worker-profile", {
                method: "PUT",
                body: JSON.stringify(fields)
            });
            activeUser = result.user;
            setMessage(message, "Your profile has been saved.");
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
}

function bytesToBase64(bytes) {
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
}

function bindAvatarForm() {
    const form = document.getElementById("avatar-form");
    if (!form) return;
    const fileInput = document.getElementById("avatar-file");
    const preview = document.getElementById("avatar-preview");
    const placeholder = document.getElementById("avatar-placeholder");
    const removeButton = document.getElementById("remove-avatar");
    const message = form.querySelector(".form-message");

    fileInput.addEventListener("change", () => {
        const file = fileInput.files[0];
        if (!file) return;
        if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 4 * 1024 * 1024) {
            setMessage(message, "Choose a JPEG, PNG, or WebP photo smaller than 4 MB.", true);
            fileInput.value = "";
            return;
        }
        preview.src = URL.createObjectURL(file);
        preview.hidden = false;
        placeholder.hidden = true;
        setMessage(message, "");
    });

    form.addEventListener("submit", async event => {
        event.preventDefault();
        const file = fileInput.files[0];
        if (!file) {
            setMessage(message, "Choose a photo first.", true);
            return;
        }
        setMessage(message, "Uploading and optimizing your photo...");
        try {
            const image = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
            const result = await apiRequest("/api/profile-picture", {
                method: "POST",
                body: JSON.stringify({ image })
            });
            activeUser.avatarUrl = result.avatarUrl;
            preview.src = `${result.avatarUrl}?updated=${Date.now()}`;
            preview.hidden = false;
            placeholder.hidden = true;
            removeButton.hidden = false;
            fileInput.value = "";
            setMessage(message, "Profile photo saved.");
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });

    removeButton.addEventListener("click", async () => {
        setMessage(message, "Removing your photo...");
        try {
            await apiRequest("/api/profile-picture", { method: "DELETE" });
            activeUser.avatarUrl = null;
            preview.removeAttribute("src");
            preview.hidden = true;
            placeholder.hidden = false;
            removeButton.hidden = true;
            setMessage(message, "Profile photo removed.");
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
}

function renderRequests(requests, role) {
    const list = document.getElementById("request-list");
    if (!list) return;
    list.replaceChildren();
    if (!requests.length) {
        addTextElement(list, "p", "You do not have any requests yet.", "empty-state");
        return;
    }

    for (const request of requests) {
        const card = document.createElement("article");
        card.className = "request-card";
        if (request.contactAvatarUrl) {
            const image = document.createElement("img");
            image.className = "request-avatar";
            image.src = request.contactAvatarUrl;
            image.alt = `${request.contactName}'s profile photo`;
            card.append(image);
        }
        addTextElement(card, "h2", `${request.contactName} · ${request.skill}`);
        addTextElement(card, "p", request.location, "muted-text");
        addTextElement(card, "p", request.message);
        addTextElement(card, "p", `${request.status} · ${new Date(request.createdAt).toLocaleString()}`, "request-status");
        if (role === "worker" && request.contactPhone) {
            card.append(makeLink(`Call ${request.contactName}`, `tel:${request.contactPhone}`));
            if (request.status !== "closed") {
                const button = document.createElement("button");
                button.type = "button";
                button.textContent = request.status === "new" ? "Accept request" : "Close request";
                button.addEventListener("click", () => updateRequest(request.id, request.status === "new" ? "accepted" : "closed"));
                card.append(button);
            }
        }
        list.append(card);
    }
}

async function updateRequest(id, status) {
    try {
        await apiRequest(`/api/requests/${id}`, {
            method: "PATCH",
            body: JSON.stringify({ status })
        });
        await loadRequests();
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }
}

async function loadRequests() {
    const status = document.getElementById("page-message");
    try {
        const result = await apiRequest("/api/requests");
        renderRequests(result.requests, activeUser.role);
        setMessage(status, "");
    } catch (error) {
        setMessage(status, error.message, true);
        if (error.message === "Sign in to continue.") {
            window.location.replace("/Pages/login_form.html");
        }
    }
}

async function bindInbox() {
    if (!document.getElementById("request-list")) return;
    if (activeUser && activeUser.role === "admin") {
        window.location.replace("/Pages/admin.html");
        return;
    }
    if (!activeUser) {
        window.location.replace("/Pages/login_form.html");
        return;
    }
    if (activeUser.role === "worker" &&
        activeUser.workerProfile.applicationStatus !== "approved") {
        window.location.replace("/index.html");
        return;
    }
    const title = document.getElementById("inbox-title");
    title.textContent = activeUser.role === "worker" ? "Requests from clients" : "Your requests to workers";
    await loadRequests();
}

function renderApplications(applications) {
    const list = document.getElementById("application-list");
    if (!list) return;
    list.replaceChildren();
    if (!applications.length) {
        addTextElement(list, "p", "There are no pending applications.", "empty-state");
        return;
    }

    for (const application of applications) {
        const card = document.createElement("article");
        card.className = "application-card";
        addTextElement(card, "h2", `${application.name} · ${application.skill}`);
        addTextElement(card, "p", `Phone: ${application.phone}`);
        const callLink = makeLink("Call applicant", `tel:${application.phone}`);
        card.append(callLink);
        addTextElement(card, "p", `Location: ${application.location}`);
        addTextElement(card, "p", `Description: ${application.description || "Not provided"}`);
        addTextElement(card, "p", `Price: ${application.price || "Not provided"}`);
        addTextElement(card, "p", `Status: ${application.status}`);
        if (application.reviewNote) {
            addTextElement(card, "p", `Previous review note: ${application.reviewNote}`, "muted-text");
        }
        if (application.avatarUrl) {
            const image = document.createElement("img");
            image.className = "request-avatar";
            image.src = application.avatarUrl;
            image.alt = `${application.name}'s profile photo`;
            card.append(image);
        }

        const phoneCheckLabel = document.createElement("label");
        const phoneCheck = document.createElement("input");
        phoneCheck.type = "checkbox";
        phoneCheckLabel.append(phoneCheck, document.createTextNode(" I verified this phone number"));
        card.append(phoneCheckLabel);

        const skillCheckLabel = document.createElement("label");
        const skillCheck = document.createElement("input");
        skillCheck.type = "checkbox";
        skillCheckLabel.append(skillCheck, document.createTextNode(" I checked the applicant's skill"));
        card.append(skillCheckLabel);

        const noteLabel = addTextElement(card, "label", "Private verification or rejection note");
        const noteInput = document.createElement("textarea");
        noteInput.rows = 3;
        noteInput.maxLength = 500;
        noteInput.setAttribute("aria-label", "Private verification or rejection note");
        noteLabel.append(noteInput);

        const actions = document.createElement("div");
        actions.className = "dialog-actions";
        const approveButton = document.createElement("button");
        approveButton.type = "button";
        approveButton.textContent = "Approve and publish";
        approveButton.addEventListener("click", () => reviewApplication(application.id, {
            status: "approved",
            note: noteInput.value.trim(),
            phoneVerified: phoneCheck.checked,
            skillVerified: skillCheck.checked
        }));
        const rejectButton = document.createElement("button");
        rejectButton.type = "button";
        rejectButton.className = "secondary-button";
        rejectButton.textContent = "Reject application";
        rejectButton.addEventListener("click", () => reviewApplication(application.id, {
            status: "rejected",
            note: noteInput.value.trim()
        }));
        actions.append(approveButton, rejectButton);
        card.append(actions);
        list.append(card);
    }
}

async function loadApplications() {
    const status = document.getElementById("page-message");
    try {
        const result = await apiRequest("/api/admin/applications");
        renderApplications(result.applications);
        setMessage(status, "");
    } catch (error) {
        setMessage(status, error.message, true);
        if (error.message === "Sign in to continue.") {
            window.location.replace("/Pages/login_form.html");
        }
    }
}

async function reviewApplication(workerId, review) {
    const status = document.getElementById("page-message");
    try {
        await apiRequest(`/api/admin/applications/${workerId}`, {
            method: "PATCH",
            body: JSON.stringify(review)
        });
        await loadApplications();
        setMessage(status, review.status === "approved"
            ? "Worker approved and published."
            : "Application rejected. The worker can update and resubmit.");
    } catch (error) {
        setMessage(status, error.message, true);
    }
}

function renderCustomerCareSubmissions(submissions) {
    const list = document.getElementById("customer-care-list");
    if (!list) return;
    list.replaceChildren();
    if (!submissions.length) {
        addTextElement(list, "p", "There are no customer care messages or suggestions.", "empty-state");
        return;
    }

    const categories = {
        support: "Customer care",
        missing_service: "Missing skill or location",
        feedback: "Feedback or review"
    };
    for (const submission of submissions) {
        const card = document.createElement("article");
        card.className = "application-card";
        addTextElement(card, "h3",
            `${categories[submission.category] || "Customer message"} · ${submission.status}`);
        addTextElement(card, "p", `${submission.name} · ${submission.phone}`);
        addTextElement(card, "p", `Submitted ${new Date(submission.createdAt).toLocaleString()}`);
        if (submission.skill) addTextElement(card, "p", `Skill requested: ${submission.skill}`);
        if (submission.location) addTextElement(card, "p", `Location requested: ${submission.location}`);
        addTextElement(card, "p", submission.message);
        if (submission.status === "new") {
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = "Mark reviewed";
            button.addEventListener("click", () => reviewCustomerCareSubmission(submission.id));
            card.append(button);
        } else if (submission.reviewedAt) {
            addTextElement(card, "p",
                `Reviewed ${new Date(submission.reviewedAt).toLocaleString()}`, "muted-text");
        }
        list.append(card);
    }
}

async function loadCustomerCareSubmissions() {
    const status = document.getElementById("page-message");
    try {
        const result = await apiRequest("/api/admin/customer-care");
        renderCustomerCareSubmissions(result.submissions);
    } catch (error) {
        setMessage(status, error.message, true);
    }
}

async function reviewCustomerCareSubmission(submissionId) {
    const status = document.getElementById("page-message");
    try {
        await apiRequest(`/api/admin/customer-care/${submissionId}`, {
            method: "PATCH",
            body: JSON.stringify({ status: "reviewed" })
        });
        await loadCustomerCareSubmissions();
        setMessage(status, "Customer care submission marked as reviewed.");
    } catch (error) {
        setMessage(status, error.message, true);
    }
}

async function bindAdminPage() {
    if (!document.getElementById("application-list")) return;
    if (!activeUser || activeUser.role !== "admin") {
        window.location.replace("/index.html");
        return;
    }
    const management = document.getElementById("admin-management");
    if (management) management.hidden = activeUser.adminLevel !== "owner";
    await Promise.all([
        loadApplications(),
        loadAdminWorkers(),
        loadCustomerCareSubmissions()
    ]);
    if (activeUser.adminLevel === "owner") {
        await loadAdmins();
        bindMinorAdminForm();
        bindRecoveryCodeForm();
    }
}

async function loadAdminWorkers() {
    const list = document.getElementById("admin-worker-list");
    if (!list) return;
    try {
        const result = await apiRequest("/api/admin/workers");
        list.replaceChildren();
        if (!result.workers.length) {
            addTextElement(list, "p", "There are no worker accounts.", "empty-state");
            return;
        }
        for (const worker of result.workers) {
            const card = document.createElement("article");
            card.className = "application-card";
            if (worker.avatarUrl) {
                const image = document.createElement("img");
                image.className = "request-avatar";
                image.src = worker.avatarUrl;
                image.alt = `${worker.name}'s profile photo`;
                card.append(image);
            }
            addTextElement(card, "h3", `${worker.name} · ${worker.skill}`);
            addTextElement(card, "p", `${worker.phone} · ${worker.location} · ${worker.status}`);
            if (activeUser.adminLevel === "owner") {
                const button = document.createElement("button");
                button.type = "button";
                button.className = "secondary-button";
                button.textContent = "Delete worker account";
                button.addEventListener("click", () => deleteWorker(worker));
                card.append(button);
            }
            list.append(card);
        }
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }
}

async function deleteWorker(worker) {
    if (!window.confirm(`Permanently delete ${worker.name}'s account, photo, profile, and requests?`)) return;
    try {
        await apiRequest(`/api/admin/workers/${worker.id}`, { method: "DELETE" });
        setMessage(document.getElementById("page-message"), "Worker account deleted.");
        await Promise.all([loadAdminWorkers(), loadApplications()]);
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }
}

async function loadAdmins() {
    const list = document.getElementById("admin-list");
    if (!list) return;
    try {
        const result = await apiRequest("/api/admin/admins");
        list.replaceChildren();
        for (const admin of result.admins) {
            const card = document.createElement("article");
            card.className = "application-card";
            addTextElement(card, "h3", `${admin.name} · ${admin.level === "owner" ? "Owner" : "Minor admin"}`);
            addTextElement(card, "p", admin.phone);
            if (admin.level === "moderator") {
                const button = document.createElement("button");
                button.type = "button";
                button.className = "secondary-button";
                button.textContent = "Remove minor admin";
                button.addEventListener("click", () => removeAdmin(admin));
                card.append(button);
            }
            list.append(card);
        }
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }
}

function bindMinorAdminForm() {
    const form = document.getElementById("minor-admin-form");
    if (!form) return;
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const message = form.querySelector(".form-message");
        const body = Object.fromEntries(new FormData(form).entries());
        setMessage(message, "Creating minor admin...");
        try {
            await apiRequest("/api/admin/admins", {
                method: "POST",
                body: JSON.stringify(body)
            });
            form.reset();
            setMessage(message, "Minor admin created. Give them their sign-in details privately.");
            await loadAdmins();
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
}

function bindRecoveryCodeForm() {
    const form = document.getElementById("admin-recovery-form");
    if (!form || form.dataset.bound === "true") return;
    form.dataset.bound = "true";
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const message = form.querySelector(".form-message");
        const resultPanel = document.getElementById("recovery-result");
        resultPanel.hidden = true;
        setMessage(message, "Creating a recovery code...");
        try {
            const result = await apiRequest("/api/admin/password-resets", {
                method: "POST",
                body: JSON.stringify({ phone: new FormData(form).get("phone") })
            });
            document.getElementById("recovery-code").textContent = result.recoveryCode;
            document.getElementById("recovery-expiry").textContent =
                `Expires ${new Date(result.expiresAt).toLocaleTimeString()}.`;
            resultPanel.hidden = false;
            form.reset();
            setMessage(message, "Code created. Share it only after verifying the account holder.");
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
    document.getElementById("copy-recovery-code").addEventListener("click", async () => {
        const message = form.querySelector(".form-message");
        try {
            await navigator.clipboard.writeText(document.getElementById("recovery-code").textContent);
            setMessage(message, "Code copied. Share it only with the verified account holder.");
        } catch (error) {
            setMessage(message, `Could not copy the code: ${error.message}`, true);
        }
    });
}

function bindPasswordResetForm() {
    const form = document.getElementById("password-reset-form");
    if (!form || form.dataset.bound === "true") return;
    form.dataset.bound = "true";
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const message = form.querySelector(".form-message");
        const fields = Object.fromEntries(new FormData(form).entries());
        if (fields.newPassword !== fields.confirmPassword) {
            setMessage(message, "The new passwords do not match.", true);
            return;
        }
        delete fields.confirmPassword;
        setMessage(message, "Resetting password...");
        try {
            await apiRequest("/api/auth/password-reset", {
                method: "POST",
                body: JSON.stringify(fields)
            });
            form.reset();
            for (const field of form.elements) field.disabled = true;
            setMessage(message, "Password reset. You can now sign in with your new password.");
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
}

async function removeAdmin(admin) {
    if (!window.confirm(`Remove ${admin.name}'s minor admin access and account?`)) return;
    try {
        await apiRequest(`/api/admin/admins/${admin.id}`, { method: "DELETE" });
        setMessage(document.getElementById("page-message"), "Minor admin removed.");
        await loadAdmins();
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }
}

function bindSearch() {
    const form = document.getElementById("worker-search");
    if (!form) return;
    form.addEventListener("submit", event => {
        event.preventDefault();
        loadWorkers();
    });
}

function bindLogout() {
    for (const button of document.querySelectorAll("#logout-button")) {
        button.addEventListener("click", async () => {
            try {
                await apiRequest("/api/auth/logout", { method: "POST" });
                window.location.assign("/index.html");
            } catch (error) {
                setMessage(document.getElementById("page-message"), error.message, true);
            }
        });
    }
}

document.addEventListener("DOMContentLoaded", async () => {
    bindRegisterForm();
    bindLoginForm();
    bindPasswordResetForm();
    bindContactForm();
    bindCustomerCareForm();
    bindAvatarForm();
    bindSearch();
    bindLogout();

    try {
        await loadSession();
        await Promise.all([loadProfile(), bindInbox(), bindAdminPage()]);
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }

    const guestButton = document.getElementById("browse-as-guest");
    if (guestButton) guestButton.addEventListener("click", () => {
        document.getElementById("rolepopup").hidden = true;
    });
    if (document.getElementById("worker-list")) await loadWorkers();
});
