"use strict";

const installButton = document.getElementById("install-app");
const installHelp = document.getElementById("install-help");
const appStatus = document.getElementById("app-status");
let installPrompt = null;
let seenNotificationIds = null;

window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    installPrompt = event;
    installButton.hidden = false;
});

installButton.addEventListener("click", async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    installButton.hidden = true;
});

window.addEventListener("appinstalled", () => {
    installButton.hidden = true;
    installHelp.hidden = true;
    appStatus.textContent = "GamSkills beta is installed on your device.";
});

if (/iPhone|iPad|iPod/.test(navigator.userAgent) && !window.navigator.standalone) {
    installHelp.textContent = "On iPhone: open this page in Safari, tap Share, then choose Add to Home Screen.";
    installHelp.hidden = false;
}

async function loadAccount() {
    try {
        const response = await fetch("/api/session", { credentials: "same-origin" });
        if (!response.ok) throw new Error(`Account check failed (${response.status}).`);
        const { user } = await response.json();
        if (!user) {
            appStatus.textContent = "Sign in to see your requests and account.";
            return;
        }
        appStatus.textContent = `Signed in as ${user.name}.`;
        document.getElementById("requests-link").href = "/Pages/inbox.html";
        document.getElementById("profile-link").href = "/Pages/profile.html";
        bindBrowserNotificationPermission();
        await loadNotifications();
        window.setInterval(() => void loadNotifications(), 15000);
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden) void loadNotifications();
        });
    } catch (error) {
        appStatus.textContent = error.message;
    }
}

function setAppCount(id, count) {
    const badge = document.getElementById(id);
    badge.hidden = count === 0;
    badge.textContent = count > 99 ? "99+" : String(count);
}

async function loadNotifications() {
    try {
        const response = await fetch("/api/notifications", { credentials: "same-origin" });
        if (!response.ok) throw new Error(`Notification check failed (${response.status}).`);
        const result = await response.json();
        setAppCount("requests-count", result.unreadByDestination.inbox);
        setAppCount("profile-count", result.unreadByDestination.profile);
        if (seenNotificationIds) {
            for (const item of result.notifications) {
                if (!seenNotificationIds.has(item.id) && !item.read) {
                    if (document.hidden && "Notification" in window &&
                        Notification.permission === "granted") {
                        const alert = new Notification(item.title, { body: item.body });
                        alert.onclick = () => {
                            window.focus();
                            window.location.assign(item.href);
                        };
                    } else {
                        document.getElementById("notification-status").textContent =
                            `${item.title}: ${item.body}`;
                    }
                }
            }
        }
        seenNotificationIds = new Set(result.notifications.map(item => item.id));
    } catch (error) {
        document.getElementById("notification-status").textContent = error.message;
    }
}

function bindBrowserNotificationPermission() {
    const button = document.getElementById("enable-notifications");
    if (!("Notification" in window) || !window.isSecureContext) return;
    button.hidden = false;
    button.addEventListener("click", async () => {
        try {
            const permission = await Notification.requestPermission();
            button.textContent = permission === "granted"
                ? "Browser alerts enabled"
                : "Browser alerts were not enabled";
            button.disabled = permission !== "default";
        } catch (error) {
            document.getElementById("notification-status").textContent = error.message;
        }
    });
    if (Notification.permission !== "default") {
        button.textContent = Notification.permission === "granted"
            ? "Browser alerts enabled"
            : "Browser alerts blocked in settings";
        button.disabled = true;
    }
}

if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/beta-app/sw.js", { scope: "/" })
        .catch(error => {
            appStatus.textContent = `Offline setup could not start: ${error.message}`;
        });
}

loadAccount();
