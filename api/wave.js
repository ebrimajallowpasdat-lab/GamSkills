"use strict";

const WAVE_API_BASE = "https://api.wave.com/v1";

class WaveApiError extends Error {}

async function waveRequest(apiKey, endpoint, options = {}) {
    let response;
    try {
        response = await (options.fetchImpl || fetch)(`${WAVE_API_BASE}${endpoint}`, {
            method: options.method || "GET",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json"
            },
            ...(options.body ? { body: JSON.stringify(options.body) } : {}),
            signal: AbortSignal.timeout(15000)
        });
    } catch {
        throw new WaveApiError("Could not connect to Wave. Try again later.");
    }
    let result;
    try {
        result = await response.json();
    } catch {
        throw new WaveApiError("Wave returned an invalid response.");
    }
    if (!response.ok) throw new WaveApiError("Wave could not complete the payment request.");
    return result;
}

async function createCheckoutSession(apiKey, details, fetchImpl) {
    const result = await waveRequest(apiKey, "/checkout/sessions", {
        method: "POST",
        fetchImpl,
        body: {
            amount: String(details.amount),
            currency: details.currency,
            client_reference: details.clientReference,
            success_url: details.successUrl,
            error_url: details.errorUrl
        }
    });
    if (typeof result.id !== "string" || typeof result.wave_launch_url !== "string") {
        throw new WaveApiError("Wave did not return a checkout session.");
    }
    let launchUrl;
    try {
        launchUrl = new URL(result.wave_launch_url);
    } catch {
        throw new WaveApiError("Wave returned an invalid checkout URL.");
    }
    if (launchUrl.protocol !== "https:" ||
        (launchUrl.hostname !== "wave.com" && !launchUrl.hostname.endsWith(".wave.com"))) {
        throw new WaveApiError("Wave returned an invalid checkout URL.");
    }
    return { id: result.id, launchUrl: result.wave_launch_url };
}

async function getCheckoutSession(apiKey, sessionId, fetchImpl) {
    const result = await waveRequest(apiKey,
        `/checkout/sessions/${encodeURIComponent(sessionId)}`, { fetchImpl });
    if (typeof result.payment_status !== "string" || typeof result.checkout_status !== "string") {
        throw new WaveApiError("Wave returned an invalid checkout status.");
    }
    return result;
}

module.exports = { WaveApiError, createCheckoutSession, getCheckoutSession };
