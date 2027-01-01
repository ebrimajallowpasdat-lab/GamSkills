"use strict";

let activeUser = null;
let activeConversationId = null;
let activeRecorder = null;
let recordedVoiceNote = null;
let seenNotificationIds = null;
let notificationToastTimer = null;
let notificationElements = null;
let notificationLoading = false;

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
        if (worker.averageRating) {
            addTextElement(details, "p", `★ ${worker.averageRating} · ${worker.reviewCount} reviews`, "muted-text");
        }
        if (worker.description) addTextElement(details, "p", worker.description);
        if (worker.price) addTextElement(details, "p", worker.price, "price");
        details.append(makeLink("View full profile", worker.profileUrl || `/Pages/worker.html?id=${worker.id}`));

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

async function loadPublicWorkerProfile() {
    const container = document.getElementById("public-worker-profile");
    if (!container) return;
    const workerId = new URLSearchParams(window.location.search).get("id");
    if (!/^\d+$/.test(workerId || "")) {
        setMessage(document.getElementById("worker-profile-message"), "Choose a valid worker profile.", true);
        return;
    }
    try {
        const result = await apiRequest(`/api/workers/${workerId}`);
        renderPublicWorkerProfile(result.worker);
    } catch (error) {
        setMessage(document.getElementById("worker-profile-message"), error.message, true);
    }
}

function renderPublicWorkerProfile(worker) {
    const container = document.getElementById("public-worker-profile");
    container.replaceChildren();
    const header = document.createElement("header");
    header.className = "public-worker-header";
    const image = document.createElement("img");
    image.src = worker.avatarUrl || "/images/logo.webp";
    image.alt = worker.avatarUrl ? `${worker.name}'s profile photo` : "";
    header.append(image);
    const introduction = document.createElement("div");
    addTextElement(introduction, "h1", worker.name);
    addTextElement(introduction, "p", `${worker.skill} · ${worker.location}`);
    addTextElement(introduction, "p", worker.averageRating
        ? `★ ${worker.averageRating} from ${worker.reviewCount} reviews`
        : "New worker · no reviews yet");
    if (worker.price) addTextElement(introduction, "p", worker.price, "price");
    if (activeUser?.role === "client") {
        const contactButton = document.createElement("button");
        contactButton.type = "button";
        contactButton.textContent = "Contact worker";
        contactButton.addEventListener("click", () => openContactDialog(worker));
        introduction.append(contactButton);
    } else if (!activeUser) {
        introduction.append(makeLink("Log in to contact", "/Pages/login_form.html"));
    }
    header.append(introduction);
    container.append(header);
    if (worker.description) {
        const about = document.createElement("section");
        about.className = "empty-state";
        addTextElement(about, "h2", "About");
        addTextElement(about, "p", worker.description);
        container.append(about);
    }
    addTextElement(container, "h2", "Work photos");
    const gallery = document.createElement("section");
    gallery.className = "portfolio-grid";
    if (!worker.photos.length) addTextElement(gallery, "p", "No work photos have been added yet.", "empty-state");
    for (const photo of worker.photos) {
        const card = document.createElement("article");
        card.className = "portfolio-card";
        const photoImage = document.createElement("img");
        photoImage.src = `data:${photo.mimeType};base64,${photo.imageData}`;
        photoImage.alt = photo.caption || `${worker.name}'s work`;
        card.append(photoImage);
        if (photo.caption) addTextElement(card, "p", photo.caption);
        const comments = document.createElement("section");
        comments.className = "portfolio-comments";
        addTextElement(comments, "h3", "Comments");
        for (const item of photo.comments) {
            addTextElement(comments, "p", `${item.authorName}: ${item.comment}`);
        }
        if (activeUser?.role === "client") {
            const form = document.createElement("form");
            const input = document.createElement("textarea");
            input.rows = 2;
            input.maxLength = 500;
            input.required = true;
            input.placeholder = "Comment on this work";
            input.setAttribute("aria-label", "Comment on this work");
            const button = document.createElement("button");
            button.type = "submit";
            button.textContent = "Add comment";
            const message = addTextElement(form, "p", "", "form-message");
            form.append(input, button);
            form.addEventListener("submit", async event => {
                event.preventDefault();
                setMessage(message, "Adding comment...");
                try {
                    await apiRequest(`/api/portfolio/${photo.id}/comments`, {
                        method: "POST",
                        body: JSON.stringify({ comment: input.value.trim() })
                    });
                    await loadPublicWorkerProfile();
                } catch (error) {
                    setMessage(message, error.message, true);
                }
            });
            comments.append(form);
        }
        card.append(comments);
        gallery.append(card);
    }
    container.append(gallery);
    addTextElement(container, "h2", "Client feedback");
    const reviews = document.createElement("section");
    reviews.className = "application-list";
    if (!worker.reviews.length) addTextElement(reviews, "p", "No client feedback yet.", "empty-state");
    for (const review of worker.reviews) {
        const card = document.createElement("article");
        card.className = "review-card";
        addTextElement(card, "strong", `${"★".repeat(review.rating)}${"☆".repeat(5 - review.rating)} · ${review.reviewerName}`);
        addTextElement(card, "p", review.feedback);
        reviews.append(card);
    }
    container.append(reviews);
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
    if (activeUser) setupNotificationCenter();
}

function setCountBadge(badge, count, label) {
    const visible = count > 0;
    badge.hidden = !visible;
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.setAttribute("aria-label", `${count} unread ${label}`);
}

function addNavigationCountBadges() {
    const links = [
        { selector: "#inbox-link, #profile-inbox-link", destination: "inbox" },
        { selector: "#admin-link, #inbox-admin-link", destination: "admin" },
        { selector: "#profile-link, #inbox-profile-link", destination: "profile" }
    ];
    for (const { selector, destination } of links) {
        for (const link of document.querySelectorAll(selector)) {
            const badge = document.createElement("span");
            badge.className = "nav-count";
            badge.dataset.notificationDestination = destination;
            badge.hidden = true;
            link.append(badge);
        }
    }
}

function setupNotificationCenter() {
    const footer = document.querySelector(".bottom-bar");
    if (!footer || notificationElements) return;
    addNavigationCountBadges();

    const center = document.createElement("div");
    center.className = "notification-center";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "notification-button";
    button.setAttribute("aria-expanded", "false");
    const bell = document.createElement("span");
    bell.textContent = "🔔";
    const label = document.createElement("span");
    label.textContent = "Alerts";
    const countBadge = document.createElement("span");
    countBadge.className = "notification-count";
    countBadge.hidden = true;
    button.append(bell, document.createElement("br"), label, countBadge);

    const panel = document.createElement("section");
    panel.className = "notification-panel";
    panel.hidden = true;
    panel.setAttribute("aria-label", "Notifications");
    const header = document.createElement("div");
    header.className = "notification-panel-header";
    addTextElement(header, "h2", "Notifications");
    const markAllButton = document.createElement("button");
    markAllButton.type = "button";
    markAllButton.textContent = "Mark all read";
    markAllButton.hidden = true;
    header.append(markAllButton);
    const actions = document.createElement("div");
    actions.className = "notification-actions";
    const browserAlertsButton = document.createElement("button");
    browserAlertsButton.type = "button";
    const notificationPermissionAvailable = "Notification" in window && window.isSecureContext;
    browserAlertsButton.hidden = !notificationPermissionAvailable;
    const notificationStatus = addTextElement(panel, "p", "", "muted-text");
    const items = document.createElement("div");
    items.className = "notification-items";
    panel.append(header, actions, notificationStatus, items);
    actions.append(browserAlertsButton);
    center.append(button, panel);
    footer.append(center);

    notificationElements = { button, panel, countBadge, markAllButton, browserAlertsButton, notificationStatus, items };

    function updateBrowserAlertsButton() {
        if (!notificationPermissionAvailable) return;
        if (Notification.permission === "granted") {
            browserAlertsButton.textContent = "Browser alerts enabled";
            browserAlertsButton.disabled = true;
        } else if (Notification.permission === "denied") {
            browserAlertsButton.textContent = "Browser alerts blocked in settings";
            browserAlertsButton.disabled = true;
        } else {
            browserAlertsButton.textContent = "Enable browser alerts";
            browserAlertsButton.disabled = false;
        }
    }
    updateBrowserAlertsButton();

    button.addEventListener("click", () => {
        panel.hidden = !panel.hidden;
        button.setAttribute("aria-expanded", String(!panel.hidden));
        if (!panel.hidden) void loadNotifications();
    });
    markAllButton.addEventListener("click", async () => {
        try {
            await apiRequest("/api/notifications/read-all", { method: "POST", body: "{}" });
            await loadNotifications();
        } catch (error) {
            setMessage(notificationStatus, error.message, true);
        }
    });
    browserAlertsButton.addEventListener("click", async () => {
        try {
            const permission = await Notification.requestPermission();
            updateBrowserAlertsButton();
            setMessage(notificationStatus, permission === "granted"
                ? "Browser alerts are enabled while GamSkills is open."
                : "Browser alerts were not enabled. In-app alerts will still appear.");
        } catch (error) {
            setMessage(notificationStatus, error.message, true);
        }
    });
    document.addEventListener("click", event => {
        if (!center.contains(event.target) && !panel.hidden) {
            panel.hidden = true;
            button.setAttribute("aria-expanded", "false");
        }
    });
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) void loadNotifications();
    });
    window.addEventListener("focus", () => void loadNotifications());
    void loadNotifications();
    window.setInterval(() => void loadNotifications(), 15000);
}

function showNotificationAlert(notification) {
    if (!notificationElements) return;
    const toast = document.createElement("div");
    toast.className = "notification-toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    addTextElement(toast, "strong", notification.title);
    addTextElement(toast, "p", notification.body);
    document.body.append(toast);
    if (notificationToastTimer) window.clearTimeout(notificationToastTimer);
    notificationToastTimer = window.setTimeout(() => toast.remove(), 6000);

    if (document.hidden && "Notification" in window && Notification.permission === "granted") {
        const alert = new Notification(notification.title, { body: notification.body });
        alert.onclick = () => {
            window.focus();
            window.location.assign(notification.href);
        };
    }
}

function renderNotifications(result) {
    if (!notificationElements) return;
    const { notifications, unreadCount, unreadByDestination } = result;
    const { countBadge, markAllButton, items } = notificationElements;
    const newUnreadNotifications = seenNotificationIds
        ? notifications.filter(item => !seenNotificationIds.has(item.id) && !item.read)
        : [];
    setCountBadge(countBadge, unreadCount, "notifications");
    markAllButton.hidden = unreadCount === 0;
    for (const badge of document.querySelectorAll(".nav-count")) {
        setCountBadge(badge, unreadByDestination[badge.dataset.notificationDestination] || 0,
            badge.dataset.notificationDestination === "admin" ? "admin alerts" : "alerts");
    }

    items.replaceChildren();
    if (!notifications.length) {
        addTextElement(items, "p", "You have no notifications yet.", "empty-state");
    }
    const currentIds = new Set();
    for (const notification of notifications) {
        currentIds.add(notification.id);
        const target = new URL(notification.href, window.location.origin);
        if (target.origin !== window.location.origin) {
            throw new Error("A notification has an invalid destination.");
        }
        const link = document.createElement("a");
        link.className = `notification-item${notification.read ? "" : " unread"}`;
        link.href = `${target.pathname}${target.search}${target.hash}`;
        addTextElement(link, "strong", notification.title);
        addTextElement(link, "span", notification.body);
        const time = document.createElement("time");
        time.dateTime = notification.createdAt;
        time.textContent = new Date(notification.createdAt).toLocaleString();
        link.append(time);
        if (!notification.read) {
            link.addEventListener("click", async event => {
                event.preventDefault();
                try {
                    await apiRequest(`/api/notifications/${notification.id}/read`, {
                        method: "POST",
                        body: "{}"
                    });
                    await loadNotifications();
                    window.location.assign(link.href);
                } catch (error) {
                    setMessage(notificationElements.notificationStatus, error.message, true);
                }
            });
        }
        items.append(link);
    }
    if (newUnreadNotifications.length) showNotificationAlert(newUnreadNotifications[0]);
    seenNotificationIds = currentIds;
}

async function loadNotifications() {
    if (!notificationElements || !activeUser || notificationLoading) return;
    notificationLoading = true;
    try {
        const result = await apiRequest("/api/notifications");
        renderNotifications(result);
        if (!notificationElements.notificationStatus.classList.contains("error-message")) {
            setMessage(notificationElements.notificationStatus, "");
        }
    } catch (error) {
        setMessage(notificationElements.notificationStatus, error.message, true);
    } finally {
        notificationLoading = false;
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
        const photoInput = form.querySelector('input[name="photo"]');
        const photo = photoInput?.files[0];
        if (form.dataset.role === "worker" &&
            (!photo || !["image/jpeg", "image/png", "image/webp"].includes(photo.type) ||
                photo.size > 4 * 1024 * 1024)) {
            setMessage(message, "Choose a JPEG, PNG, or WebP profile photo smaller than 4 MB.", true);
            return;
        }
        const body = Object.fromEntries(fields.entries());
        delete body.confirmPassword;
        delete body.photo;
        body.role = form.dataset.role;
        const referralCode = sessionStorage.getItem("gamskills-referral-code");
        if (referralCode) body.referralCode = referralCode;
        setMessage(message, "Creating your account...");
        try {
            if (photo) {
                body.image = bytesToBase64(new Uint8Array(await photo.arrayBuffer()));
            }
            await apiRequest("/api/auth/register", {
                method: "POST",
                body: JSON.stringify(body)
            });
            sessionStorage.removeItem("gamskills-referral-code");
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
    bindPortfolioForm();
    await loadWorkerPortfolio();
}

function bytesToBase64(bytes) {
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
}

function bindPortfolioForm() {
    const form = document.getElementById("portfolio-form");
    if (!form) return;
    const fileInput = document.getElementById("portfolio-photo");
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const message = form.querySelector(".form-message");
        const file = fileInput.files[0];
        if (!file || !["image/jpeg", "image/png", "image/webp"].includes(file.type) ||
            file.size > 4 * 1024 * 1024) {
            setMessage(message, "Choose a JPEG, PNG, or WebP work photo smaller than 4 MB.", true);
            return;
        }
        setMessage(message, "Uploading and optimizing your work photo...");
        try {
            await apiRequest("/api/worker-portfolio", {
                method: "POST",
                body: JSON.stringify({
                    image: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
                    caption: document.getElementById("portfolio-caption").value.trim()
                })
            });
            form.reset();
            setMessage(message, "Work photo added to your portfolio.");
            await loadWorkerPortfolio();
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
}

async function loadWorkerPortfolio() {
    const list = document.getElementById("my-portfolio");
    if (!list) return;
    try {
        const result = await apiRequest("/api/worker-portfolio");
        list.replaceChildren();
        if (!result.photos.length) {
            addTextElement(list, "p", "Add your first work photo.", "empty-state");
            return;
        }
        for (const photo of result.photos) {
            const card = document.createElement("article");
            card.className = "portfolio-card";
            const image = document.createElement("img");
            image.src = `data:${photo.mimeType};base64,${photo.imageData}`;
            image.alt = photo.caption || "Worker portfolio photo";
            card.append(image);
            if (photo.caption) addTextElement(card, "p", photo.caption);
            const removeButton = document.createElement("button");
            removeButton.type = "button";
            removeButton.className = "secondary-button";
            removeButton.textContent = "Delete work photo";
            removeButton.addEventListener("click", async () => {
                if (!window.confirm("Delete this work photo?")) return;
                try {
                    await apiRequest(`/api/worker-portfolio/${photo.id}`, { method: "DELETE" });
                    await loadWorkerPortfolio();
                } catch (error) {
                    setMessage(document.getElementById("application-status"), error.message, true);
                }
            });
            card.append(removeButton);
            list.append(card);
        }
    } catch (error) {
        setMessage(document.getElementById("application-status"), error.message, true);
    }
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
        const chatButton = document.createElement("button");
        chatButton.type = "button";
        chatButton.textContent = "Open conversation";
        chatButton.addEventListener("click", () => openConversation(request));
        card.append(chatButton);
        renderAgreementControls(card, request, role);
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
        if (role === "client" && request.status === "closed" && !request.hasReview) {
            const reviewForm = document.createElement("form");
            reviewForm.className = "review-form";
            const ratingLabel = document.createElement("label");
            ratingLabel.className = "rating-select";
            ratingLabel.append(document.createTextNode("Rate this worker"));
            const rating = document.createElement("select");
            rating.setAttribute("aria-label", "Worker rating");
            rating.required = true;
            for (let value = 5; value >= 1; value -= 1) {
                const option = document.createElement("option");
                option.value = String(value);
                option.textContent = `${value} ${value === 1 ? "star" : "stars"}`;
                rating.append(option);
            }
            ratingLabel.append(rating);
            const feedback = document.createElement("textarea");
            feedback.rows = 2;
            feedback.maxLength = 500;
            feedback.minLength = 2;
            feedback.required = true;
            feedback.placeholder = "Share feedback about the work";
            const submit = document.createElement("button");
            submit.type = "submit";
            submit.textContent = "Submit rating";
            const result = addTextElement(reviewForm, "p", "", "form-message");
            reviewForm.append(ratingLabel, feedback, submit);
            reviewForm.addEventListener("submit", async event => {
                event.preventDefault();
                setMessage(result, "Submitting your rating...");
                try {
                    await apiRequest(`/api/requests/${request.id}/review`, {
                        method: "POST",
                        body: JSON.stringify({ rating: Number(rating.value), feedback: feedback.value.trim() })
                    });
                    await loadRequests();
                } catch (error) {
                    setMessage(result, error.message, true);
                }
            });
            card.append(reviewForm);
        } else if (role === "client" && request.hasReview) {
            addTextElement(card, "p", "You rated this worker.", "muted-text");
        }
        list.append(card);
    }
}

function agreementButton(parent, label, action, className = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    if (className) button.className = className;
    button.addEventListener("click", action);
    parent.append(button);
    return button;
}

function renderAgreementControls(card, request, role) {
    const panel = document.createElement("section");
    panel.className = "agreement-panel";
    addTextElement(panel, "h3", "Job agreement");
    const agreement = request.agreement;
    if (!agreement) {
        if (role === "worker" && request.status === "accepted") {
            const form = document.createElement("form");
            form.className = "agreement-form";
            const amountLabel = addTextElement(form, "label", "Agreed price (whole GMD)");
            const amount = document.createElement("input");
            amount.type = "number";
            amount.min = "1";
            amount.max = "10000000";
            amount.step = "1";
            amount.required = true;
            amountLabel.append(amount);
            const scopeLabel = addTextElement(form, "label", "Work included");
            const scope = document.createElement("textarea");
            scope.rows = 3;
            scope.minLength = 5;
            scope.maxLength = 2000;
            scope.required = true;
            scopeLabel.append(scope);
            const submit = document.createElement("button");
            submit.type = "submit";
            submit.textContent = "Send price agreement";
            const status = addTextElement(form, "p", "", "form-message");
            form.append(submit);
            form.addEventListener("submit", async event => {
                event.preventDefault();
                setMessage(status, "Sending price agreement...");
                try {
                    await apiRequest(`/api/requests/${request.id}/agreement`, {
                        method: "POST",
                        body: JSON.stringify({ amountGmd: Number(amount.value), scope: scope.value.trim() })
                    });
                    await loadRequests();
                } catch (error) {
                    setMessage(status, error.message, true);
                }
            });
            panel.append(form);
        } else {
            addTextElement(panel, "p", "No price agreement yet.", "muted-text");
        }
        card.append(panel);
        return;
    }

    addTextElement(panel, "p", `${agreement.status.replace("_", " ")} · D${agreement.amountGmd}`, "request-status");
    addTextElement(panel, "p", agreement.scope);
    if (agreement.disputeReason) {
        addTextElement(panel, "p", `Reported issue: ${agreement.disputeReason}`, "error-message");
    }
    if (agreement.status === "proposed" && role === "client") {
        agreementButton(panel, "Agree to the job price", async () => {
            try {
                await apiRequest(`/api/agreements/${agreement.id}/accept`, { method: "POST", body: "{}" });
                await loadRequests();
            } catch (error) {
                setMessage(document.getElementById("page-message"), error.message, true);
            }
        });
    } else if (agreement.status === "agreed" && role === "client") {
        addTextElement(panel, "p",
            `When the work is complete, pay D${agreement.amountGmd} directly to the worker's mobile-money number ${request.workerPaymentPhone || "shared privately"}. GamSkills never receives the job price.`);
    } else if (agreement.status === "agreed" && role === "worker") {
        agreementButton(panel, "Start agreed job", async () => {
            try {
                await apiRequest(`/api/agreements/${agreement.id}/start`, { method: "POST", body: "{}" });
                await loadRequests();
            } catch (error) {
                setMessage(document.getElementById("page-message"), error.message, true);
            }
        });
    } else if (agreement.status === "in_progress" && role === "worker") {
        addEvidenceUpload(panel, agreement.id, "before", "Upload before-work photo");
        addEvidenceUpload(panel, agreement.id, "after", "Submit after-work photo");
    } else if (agreement.status === "submitted" && role === "client") {
        void loadAgreementEvidence(panel, agreement.id);
        addTextElement(panel, "p",
            `Review the photos, then send D${agreement.amountGmd} directly to the worker at ${request.workerPaymentPhone || "the number they shared privately"}. Do not send the job price to GamSkills.`);
        if (!agreement.clientPaymentReference) {
            addDirectPaymentReferenceForm(panel, agreement.id);
        } else {
            addTextElement(panel, "p",
                `You reported direct payment reference: ${agreement.clientPaymentReference}.`);
            addTextElement(panel, "p", agreement.workerPaymentConfirmed
                ? "The worker confirmed receiving your direct payment."
                : "Waiting for the worker to confirm receipt.");
        }
        if (agreement.workerPaymentConfirmed) {
            agreementButton(panel, "Approve completed work", async () => {
                if (!window.confirm("Confirm the completed job? The worker keeps the full agreed price paid directly.")) return;
                try {
                    await apiRequest(`/api/agreements/${agreement.id}/approve`, { method: "POST", body: "{}" });
                    await loadRequests();
                } catch (error) {
                    setMessage(document.getElementById("page-message"), error.message, true);
                }
            });
        }
        addDisputeForm(panel, agreement.id);
    } else if (agreement.status === "submitted" && role === "worker") {
        if (agreement.clientPaymentReference && !agreement.workerPaymentConfirmed) {
            addTextElement(panel, "p",
                `The client reported sending direct payment with reference ${agreement.clientPaymentReference}. Confirm only after checking your mobile-money account.`);
            agreementButton(panel, "Confirm direct payment received", async () => {
                try {
                    await apiRequest(`/api/agreements/${agreement.id}/payment-received`,
                        { method: "POST", body: "{}" });
                    await loadRequests();
                } catch (error) {
                    setMessage(document.getElementById("page-message"), error.message, true);
                }
            });
        } else {
            addTextElement(panel, "p", agreement.workerPaymentConfirmed
                ? "You confirmed receiving the client's direct payment. Waiting for client approval."
                : "After-work photos sent. Waiting for the client's direct payment reference.");
        }
    } else if (agreement.status === "in_progress" && role === "client") {
        addDisputeForm(panel, agreement.id);
    } else if (agreement.status === "released") {
        addTextElement(panel, "p",
            "Work approved. The worker receives the full agreed job price directly. GamSkills does not charge a platform fee.");
    } else if (agreement.status === "closed") {
        addTextElement(panel, "p",
            "This dispute was closed without changing the direct payment. Arrange any refund directly with the other participant.");
    } else if (agreement.status === "disputed") {
        addTextElement(panel, "p",
            "An administrator is reviewing the report. GamSkills does not hold or freeze the direct worker payment.");
    } else if (agreement.status === "proposed" && role === "worker") {
        addTextElement(panel, "p", "Waiting for the client to agree to the job price.", "muted-text");
    }
    card.append(panel);
}

function addDirectPaymentReferenceForm(panel, agreementId) {
    const form = document.createElement("form");
    form.className = "agreement-form";
    const label = addTextElement(form, "label", "Mobile-money transaction reference");
    const reference = document.createElement("input");
    reference.minLength = 4;
    reference.maxLength = 120;
    reference.required = true;
    label.append(reference);
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.textContent = "I sent payment directly to the worker";
    const status = addTextElement(form, "p", "", "form-message");
    form.append(submit);
    form.addEventListener("submit", async event => {
        event.preventDefault();
        setMessage(status, "Recording your direct payment reference...");
        try {
            await apiRequest(`/api/agreements/${agreementId}/payment-sent`, {
                method: "POST",
                body: JSON.stringify({ paymentReference: reference.value.trim() })
            });
            await loadRequests();
        } catch (error) {
            setMessage(status, error.message, true);
        }
    });
    panel.append(form);
}

function addEvidenceUpload(panel, agreementId, kind, label) {
    const form = document.createElement("form");
    form.className = "agreement-form";
    const title = addTextElement(form, "label", label);
    const file = document.createElement("input");
    file.type = "file";
    file.accept = "image/jpeg,image/png,image/webp";
    file.required = true;
    title.append(file);
    const caption = document.createElement("input");
    caption.type = "text";
    caption.maxLength = 300;
    caption.placeholder = "Optional note";
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.textContent = label;
    const message = addTextElement(form, "p", "", "form-message");
    form.append(caption, submit);
    form.addEventListener("submit", async event => {
        event.preventDefault();
        if (!file.files[0] || file.files[0].size > 4 * 1024 * 1024) {
            setMessage(message, "Choose a JPEG, PNG, or WebP photo smaller than 4 MB.", true);
            return;
        }
        setMessage(message, "Uploading work photo...");
        try {
            await apiRequest(`/api/agreements/${agreementId}/evidence`, {
                method: "POST",
                body: JSON.stringify({
                    kind,
                    image: bytesToBase64(new Uint8Array(await file.files[0].arrayBuffer())),
                    caption: caption.value.trim()
                })
            });
            await loadRequests();
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
    panel.append(form);
}

function addDisputeForm(panel, agreementId) {
    const form = document.createElement("form");
    form.className = "agreement-form";
    const label = addTextElement(form, "label", "Report a problem, payment disagreement, or worker no-show");
    const reason = document.createElement("textarea");
    reason.minLength = 5;
    reason.maxLength = 1000;
    reason.required = true;
    label.append(reason);
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "secondary-button";
    submit.textContent = "Report issue for review";
    const status = addTextElement(form, "p", "", "form-message");
    form.append(submit);
    form.addEventListener("submit", async event => {
        event.preventDefault();
        setMessage(status, "Sending issue to support...");
        try {
            await apiRequest(`/api/agreements/${agreementId}/dispute`, {
                method: "POST",
                body: JSON.stringify({ reason: reason.value.trim() })
            });
            await loadRequests();
        } catch (error) {
            setMessage(status, error.message, true);
        }
    });
    panel.append(form);
}

async function loadAgreementEvidence(panel, agreementId) {
    const gallery = document.createElement("section");
    gallery.className = "evidence-grid";
    try {
        const result = await apiRequest(`/api/agreements/${agreementId}`);
        for (const photo of result.agreement.evidence) {
            const figure = document.createElement("figure");
            const image = document.createElement("img");
            image.src = photo.imageUrl;
            image.alt = `${photo.kind} work evidence`;
            figure.append(image);
            const caption = document.createElement("figcaption");
            caption.textContent = `${photo.kind === "before" ? "Before" : "After"}: ${photo.caption || "Work photo"}`;
            figure.append(caption);
            gallery.append(figure);
        }
        panel.prepend(gallery);
    } catch (error) {
        addTextElement(panel, "p", error.message, "error-message");
    }
}

async function openConversation(request) {
    activeConversationId = request.id;
    document.getElementById("chat-title").textContent = `Chat with ${request.contactName}`;
    document.getElementById("chat-text").value = "";
    document.getElementById("chat-dialog").showModal();
    await loadConversationMessages();
}

async function loadConversationMessages() {
    if (!activeConversationId) return;
    const list = document.getElementById("chat-messages");
    const message = document.getElementById("chat-message");
    list.replaceChildren();
    setMessage(message, "Loading conversation...");
    try {
        const result = await apiRequest(`/api/requests/${activeConversationId}/messages`);
        if (!result.messages.length) addTextElement(list, "p", "Start the conversation.", "muted-text");
        for (const entry of result.messages) {
            const bubble = document.createElement("article");
            bubble.className = `chat-bubble${entry.senderId === activeUser.id ? " own-message" : ""}`;
            addTextElement(bubble, "strong", entry.senderName);
            if (entry.message) addTextElement(bubble, "p", entry.message);
            if (entry.audioUrl && entry.audioMime) {
                const audio = document.createElement("audio");
                audio.controls = true;
                audio.preload = "none";
                audio.src = entry.audioUrl;
                bubble.append(audio);
            }
            const time = document.createElement("time");
            time.dateTime = entry.createdAt;
            time.textContent = new Date(entry.createdAt).toLocaleString();
            bubble.append(time);
            list.append(bubble);
        }
        list.scrollTop = list.scrollHeight;
        setMessage(message, "");
    } catch (error) {
        setMessage(message, error.message, true);
    }
}

function bindChat() {
    const dialog = document.getElementById("chat-dialog");
    const form = document.getElementById("chat-form");
    if (!dialog || !form || form.dataset.bound === "true") return;
    form.dataset.bound = "true";
    document.getElementById("close-chat").addEventListener("click", () => dialog.close());
    document.getElementById("refresh-chat").addEventListener("click", loadConversationMessages);
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const input = document.getElementById("chat-text");
        const message = document.getElementById("chat-message");
        setMessage(message, "Sending message...");
        try {
            await apiRequest(`/api/requests/${activeConversationId}/messages`, {
                method: "POST",
                body: JSON.stringify({ message: input.value.trim() })
            });
            input.value = "";
            await loadConversationMessages();
            await loadRequests();
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });

    document.getElementById("record-voice").addEventListener("click", async event => {
        const button = event.currentTarget;
        const status = document.getElementById("voice-status");
        if (activeRecorder?.state === "recording") {
            activeRecorder.stop();
            return;
        }
        try {
            if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
                throw new Error("Voice recording is not supported by this browser.");
            }
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            const preferredTypes = ["audio/webm", "audio/mp4", "audio/ogg"];
            const mimeType = preferredTypes.find(type => MediaRecorder.isTypeSupported(type));
            activeRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
            const chunks = [];
            activeRecorder.addEventListener("dataavailable", recorderEvent => {
                if (recorderEvent.data.size) chunks.push(recorderEvent.data);
            });
            activeRecorder.addEventListener("stop", () => {
                stream.getTracks().forEach(track => track.stop());
                recordedVoiceNote = new Blob(chunks, { type: activeRecorder.mimeType || "audio/webm" });
                document.getElementById("send-voice").hidden = !recordedVoiceNote.size;
                button.textContent = "Record voice note";
                setMessage(status, recordedVoiceNote.size > 1.5 * 1024 * 1024
                    ? "Voice note is too large. Record a shorter note."
                    : `Voice note ready (${Math.ceil(recordedVoiceNote.size / 1024)} KB).`);
            }, { once: true });
            activeRecorder.start();
            button.textContent = "Stop recording";
            document.getElementById("send-voice").hidden = true;
            setMessage(status, "Recording…");
        } catch (error) {
            setMessage(status, error.message, true);
        }
    });

    document.getElementById("send-voice").addEventListener("click", async () => {
        const status = document.getElementById("voice-status");
        if (!recordedVoiceNote || recordedVoiceNote.size > 1.5 * 1024 * 1024) {
            setMessage(status, "Record a shorter voice note before sending.", true);
            return;
        }
        setMessage(status, "Sending voice note...");
        try {
            const audioData = bytesToBase64(new Uint8Array(await recordedVoiceNote.arrayBuffer()));
            await apiRequest(`/api/requests/${activeConversationId}/messages`, {
                method: "POST",
                body: JSON.stringify({ audioData, audioMime: recordedVoiceNote.type || "audio/webm" })
            });
            recordedVoiceNote = null;
            document.getElementById("send-voice").hidden = true;
            setMessage(status, "");
            await loadConversationMessages();
            await loadRequests();
        } catch (error) {
            setMessage(status, error.message, true);
        }
    });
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
    bindChat();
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

async function loadAdminConversations() {
    const list = document.getElementById("admin-conversation-list");
    if (!list) return;
    try {
        const result = await apiRequest("/api/admin/conversations");
        list.replaceChildren();
        if (!result.messages.length) {
            addTextElement(list, "p", "There are no marketplace messages.", "empty-state");
            return;
        }
        for (const message of result.messages) {
            const card = document.createElement("article");
            card.className = "application-card";
            addTextElement(card, "h3",
                `Request ${message.requestId} · ${message.clientName} ↔ ${message.workerName}`);
            addTextElement(card, "p",
                `${message.senderName} · ${message.requestStatus} · ${new Date(message.createdAt).toLocaleString()}`,
                "muted-text");
            if (message.message) addTextElement(card, "p", message.message);
            if (message.audioUrl && message.audioMime) {
                const audio = document.createElement("audio");
                audio.controls = true;
                audio.preload = "none";
                audio.src = message.audioUrl;
                card.append(audio);
            }
            list.append(card);
        }
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }
}

async function loadReferrals() {
    const list = document.getElementById("referral-list");
    if (!list) return;
    try {
        const result = await apiRequest("/api/admin/referrals");
        list.replaceChildren();
        if (!result.referrals.length) {
            addTextElement(list, "p", "No referral links have been created yet.", "empty-state");
            return;
        }
        for (const referral of result.referrals) {
            const card = document.createElement("article");
            card.className = "application-card";
            addTextElement(card, "h3", `${referral.promoterName} · ${referral.code}`);
            addTextElement(card, "p", `Promoter phone: ${referral.promoterPhone}`);
            addTextElement(card, "p", `${referral.visits} visits · ${referral.signups} sign-ups`);
            const link = makeLink(`${window.location.origin}${referral.shareUrl}`,
                referral.shareUrl);
            link.className = "referral-link";
            card.append(link);
            const copyButton = document.createElement("button");
            copyButton.type = "button";
            copyButton.textContent = "Copy referral link";
            copyButton.addEventListener("click", async () => {
                try {
                    await navigator.clipboard.writeText(link.href);
                    setMessage(document.getElementById("page-message"), "Referral link copied.");
                } catch (error) {
                    setMessage(document.getElementById("page-message"),
                        `Could not copy the link: ${error.message}`, true);
                }
            });
            card.append(copyButton);
            list.append(card);
        }
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }
}

function bindReferralForm() {
    const form = document.getElementById("referral-form");
    if (!form || form.dataset.bound === "true") return;
    form.dataset.bound = "true";
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const message = form.querySelector(".form-message");
        const body = Object.fromEntries(new FormData(form).entries());
        setMessage(message, "Creating a tracked referral link...");
        try {
            await apiRequest("/api/admin/referrals", {
                method: "POST",
                body: JSON.stringify(body)
            });
            form.reset();
            setMessage(message, "Referral link created.");
            await loadReferrals();
        } catch (error) {
            setMessage(message, error.message, true);
        }
    });
}

async function loadPortfolioDemoAccess() {
    const status = document.getElementById("portfolio-demo-status");
    const section = document.getElementById("portfolio-demo-access");
    if (!status || !section) return;
    try {
        const result = await apiRequest("/api/admin/portfolio-demo");
        section.dataset.active = String(result.active);
        status.classList.remove("error-message");
        status.textContent = result.active
            ? `A demo link is active${result.createdAt ? ` (created ${new Date(result.createdAt).toLocaleString()})` : ""}. Its secret is shown only when you create it.`
            : "No demo link is currently active.";
        document.getElementById("create-portfolio-demo-link").textContent =
            result.active ? "Replace active link" : "Create share link";
        document.getElementById("create-portfolio-demo-link").disabled = false;
        document.getElementById("revoke-portfolio-demo-link").hidden = !result.active;
        document.getElementById("revoke-portfolio-demo-link").disabled = !result.active;
        document.getElementById("portfolio-demo-link-result").hidden = true;
    } catch (error) {
        setMessage(status, error.message, true);
    }
}

function bindPortfolioDemoAccess() {
    const section = document.getElementById("portfolio-demo-access");
    if (!section || section.dataset.bound === "true") return;
    section.dataset.bound = "true";
    const status = document.getElementById("portfolio-demo-status");
    const createButton = document.getElementById("create-portfolio-demo-link");
    const revokeButton = document.getElementById("revoke-portfolio-demo-link");
    const resultPanel = document.getElementById("portfolio-demo-link-result");
    const linkInput = document.getElementById("portfolio-demo-link");
    const openLink = document.getElementById("open-portfolio-demo-link");

    createButton.addEventListener("click", async () => {
        if (section.dataset.active === "true" &&
            !window.confirm("Creating a new link will revoke the current shared demo link. Continue?")) return;
        createButton.disabled = true;
        setMessage(status, "Creating a secure demo link...");
        try {
            const result = await apiRequest("/api/admin/portfolio-demo", {
                method: "POST",
                body: "{}"
            });
            const shareUrl = new URL(result.shareUrl, window.location.origin).href;
            linkInput.value = shareUrl;
            openLink.href = shareUrl;
            resultPanel.hidden = false;
            section.dataset.active = "true";
            revokeButton.hidden = false;
            revokeButton.disabled = false;
            createButton.textContent = "Replace active link";
            setMessage(status, "Share link created. Save or copy it now; replacing it will revoke this link.");
        } catch (error) {
            setMessage(status, error.message, true);
        } finally {
            createButton.disabled = false;
        }
    });

    revokeButton.addEventListener("click", async () => {
        if (!window.confirm("Revoke the active demo link? Anyone using it will lose access.")) return;
        revokeButton.disabled = true;
        try {
            await apiRequest("/api/admin/portfolio-demo", { method: "DELETE" });
            linkInput.value = "";
            resultPanel.hidden = true;
            await loadPortfolioDemoAccess();
        } catch (error) {
            setMessage(status, error.message, true);
        } finally {
            revokeButton.disabled = false;
        }
    });

    document.getElementById("copy-portfolio-demo-link").addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(linkInput.value);
            setMessage(status, "Demo link copied.");
        } catch (error) {
            setMessage(status, `Could not copy the link: ${error.message}`, true);
        }
    });
}

async function loadAdminAgreements() {
    const list = document.getElementById("admin-agreement-list");
    if (!list) return;
    try {
        const result = await apiRequest("/api/admin/agreements");
        list.replaceChildren();
        if (!result.agreements.length) {
            addTextElement(list, "p", "There are no job agreements.", "empty-state");
            return;
        }
        for (const agreement of result.agreements) {
            const card = document.createElement("article");
            card.className = "application-card";
            addTextElement(card, "h3",
                `D${agreement.amountGmd} · ${agreement.status} · Request ${agreement.requestId}`);
            addTextElement(card, "p", `${agreement.clientName} ↔ ${agreement.workerName}`);
            if (agreement.disputeReason) addTextElement(card, "p", `Issue: ${agreement.disputeReason}`);
            if (agreement.clientPaymentReference) {
                addTextElement(card, "p", `Client's direct-payment reference: ${agreement.clientPaymentReference}`);
            }
            addTextElement(card, "p", agreement.workerPaymentConfirmed
                ? "Worker confirmed receiving direct payment."
                : "Worker has not confirmed direct payment.");
            if (agreement.status === "disputed") {
                const actions = document.createElement("div");
                actions.className = "admin-payment-actions";
                if (agreement.clientPaymentReference && agreement.workerPaymentConfirmed) {
                    const complete = document.createElement("button");
                    complete.type = "button";
                    complete.textContent = "Mark job complete";
                    complete.addEventListener("click", async () => {
                        if (!window.confirm("Mark this directly paid job complete?")) return;
                        await resolveAgreement(agreement.id, { resolution: "release" });
                    });
                    actions.append(complete);
                }
                const close = document.createElement("button");
                close.type = "button";
                close.className = "secondary-button";
                close.textContent = "Close dispute";
                close.addEventListener("click", async () => {
                    if (!window.confirm("Close this dispute without confirming the job is complete? Any refund must be arranged directly between the participants.")) return;
                    await resolveAgreement(agreement.id, { resolution: "close" });
                });
                actions.append(close);
                card.append(actions);
            }
            list.append(card);
        }
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }
}

async function resolveAgreement(id, resolution) {
    try {
        await apiRequest(`/api/admin/agreements/${id}`, {
            method: "PATCH",
            body: JSON.stringify(resolution)
        });
        await loadAdminAgreements();
        setMessage(document.getElementById("page-message"),
            resolution.resolution === "close"
                ? "Dispute closed. Any job-payment refund must be arranged between the participants."
                : "Job marked complete. No GamSkills platform fee was charged.");
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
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
        loadCustomerCareSubmissions(),
        loadAdminConversations(),
        loadAdminAgreements()
    ]);
    if (activeUser.adminLevel === "owner") {
        bindPortfolioDemoAccess();
        await loadAdmins();
        await loadReferrals();
        await loadPortfolioDemoAccess();
        bindMinorAdminForm();
        bindRecoveryCodeForm();
        bindReferralForm();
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

async function captureReferralVisit() {
    const code = new URLSearchParams(window.location.search).get("ref")?.trim().toUpperCase();
    if (!code || !/^[A-Z0-9]{6,16}$/.test(code)) return;
    sessionStorage.setItem("gamskills-referral-code", code);
    const visitKey = `gamskills-referral-visited:${code}`;
    if (sessionStorage.getItem(visitKey)) return;
    try {
        await apiRequest(`/api/referrals/${encodeURIComponent(code)}/visit`, { method: "POST" });
        sessionStorage.setItem(visitKey, "true");
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }
}

document.addEventListener("DOMContentLoaded", async () => {
    void captureReferralVisit();
    bindRegisterForm();
    bindLoginForm();
    bindPasswordResetForm();
    bindContactForm();
    bindChat();
    bindCustomerCareForm();
    bindAvatarForm();
    bindSearch();
    bindLogout();

    try {
        await loadSession();
        await Promise.all([loadProfile(), bindInbox(), bindAdminPage(), loadPublicWorkerProfile()]);
    } catch (error) {
        setMessage(document.getElementById("page-message"), error.message, true);
    }

    const guestButton = document.getElementById("browse-as-guest");
    if (guestButton) guestButton.addEventListener("click", () => {
        document.getElementById("rolepopup").hidden = true;
    });
    if (document.getElementById("worker-list")) await loadWorkers();
});
