"use strict";

const installButton = document.getElementById("install-app");
const installHelp = document.getElementById("install-help");
const appStatus = document.getElementById("app-status");
let installPrompt = null;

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
    } catch (error) {
        appStatus.textContent = error.message;
    }
}

if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/beta-app/sw.js", { scope: "/" })
        .catch(error => {
            appStatus.textContent = `Offline setup could not start: ${error.message}`;
        });
}

loadAccount();
