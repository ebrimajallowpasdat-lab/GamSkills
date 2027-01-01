"use strict";

const demoWorkers = [
    {
        id: 1,
        name: "Awa Jallow",
        initials: "AJ",
        skill: "Tailor",
        location: "Brikama",
        rating: "4.9",
        reviews: 28,
        price: "From D150",
        description: "Repairs and custom clothing, finished with care."
    },
    {
        id: 2,
        name: "Abdoulie Sanyang",
        initials: "AS",
        skill: "Mechanic",
        location: "Serrekunda",
        rating: "4.8",
        reviews: 19,
        price: "Quote after inspection",
        description: "Reliable repairs and maintenance for cars and motorbikes."
    },
    {
        id: 3,
        name: "Fatou Ceesay",
        initials: "FC",
        skill: "Hair braiding",
        location: "Banjul",
        rating: "5.0",
        reviews: 34,
        price: "From D300",
        description: "Protective styles and neat braids for everyday or special occasions."
    },
    {
        id: 4,
        name: "Momodou Bah",
        initials: "MB",
        skill: "Carpenter",
        location: "Brikama",
        rating: "4.7",
        reviews: 16,
        price: "From D250",
        description: "Made-to-measure shelves, furniture repairs, and woodwork."
    },
    {
        id: 5,
        name: "Mariama Jatta",
        initials: "MJ",
        skill: "Baker",
        location: "Bakau",
        rating: "4.9",
        reviews: 22,
        price: "From D200",
        description: "Fresh cakes and local treats prepared for your celebration."
    },
    {
        id: 6,
        name: "Lamin Touray",
        initials: "LT",
        skill: "Painter",
        location: "Serrekunda",
        rating: "4.8",
        reviews: 13,
        price: "Free estimate",
        description: "Careful interior and exterior painting with a clean finish."
    }
];

const workerList = document.getElementById("demo-worker-list");
const resultCount = document.getElementById("demo-result-count");
const profileDialog = document.getElementById("demo-profile-dialog");
const contactDialog = document.getElementById("demo-contact-dialog");
let selectedWorker = null;

async function verifyDemoLink() {
    const token = new URLSearchParams(window.location.search).get("key") || "";
    const response = await fetch(`/api/portfolio-demo/validate?key=${encodeURIComponent(token)}`, {
        credentials: "same-origin",
        cache: "no-store"
    });
    let result;
    try {
        result = await response.json();
    } catch {
        throw new Error(`The server returned an invalid response (${response.status}).`);
    }
    if (!response.ok || !result || result.valid !== true) {
        throw new Error(result.error || "This demo link is invalid or has been revoked.");
    }
    return token;
}

function showDemoAccessError(error) {
    const message = document.createElement("main");
    message.className = "demo-access-error";
    const title = document.createElement("h1");
    title.textContent = "Demo link unavailable";
    const detail = document.createElement("p");
    detail.textContent = error.message;
    message.append(title, detail);
    document.body.replaceChildren(message);
    document.body.hidden = false;
}

function renderDemoWorkers() {
    const query = document.getElementById("demo-query").value.trim().toLowerCase();
    const location = document.getElementById("demo-location").value.trim().toLowerCase();
    const filteredWorkers = demoWorkers.filter(worker => {
        const searchableText = `${worker.name} ${worker.skill} ${worker.description}`.toLowerCase();
        return searchableText.includes(query) && worker.location.toLowerCase().includes(location);
    });

    workerList.replaceChildren();
    resultCount.textContent = `${filteredWorkers.length} sample ${filteredWorkers.length === 1 ? "worker" : "workers"}`;
    if (!filteredWorkers.length) {
        const empty = document.createElement("p");
        empty.className = "demo-empty";
        empty.textContent = "No sample workers match. Try another skill or location.";
        workerList.append(empty);
        return;
    }

    for (const worker of filteredWorkers) {
        const card = document.createElement("article");
        card.className = "demo-worker-card";
        const avatar = document.createElement("div");
        avatar.className = "demo-worker-avatar";
        avatar.setAttribute("aria-hidden", "true");
        avatar.textContent = worker.initials;
        const info = document.createElement("div");
        info.className = "demo-worker-info";
        const name = document.createElement("h4");
        name.textContent = worker.name;
        const skill = document.createElement("p");
        skill.className = "demo-worker-skill";
        skill.textContent = worker.skill;
        const locationText = document.createElement("p");
        locationText.className = "demo-worker-location";
        locationText.textContent = worker.location;
        info.append(name, skill, locationText);

        const rating = document.createElement("p");
        rating.className = "demo-worker-rating";
        rating.textContent = `★ ${worker.rating} · ${worker.reviews} reviews`;
        const description = document.createElement("p");
        description.className = "demo-worker-description";
        description.textContent = worker.description;
        const price = document.createElement("p");
        price.className = "demo-worker-price";
        price.textContent = worker.price;
        const actions = document.createElement("div");
        actions.className = "demo-card-actions";
        const viewButton = document.createElement("button");
        viewButton.type = "button";
        viewButton.textContent = "View profile";
        viewButton.addEventListener("click", () => showDemoProfile(worker));
        const contactButton = document.createElement("button");
        contactButton.type = "button";
        contactButton.textContent = "Contact";
        contactButton.addEventListener("click", () => showDemoContact(worker));
        actions.append(viewButton, contactButton);
        card.append(avatar, info, rating, description, price, actions);
        workerList.append(card);
    }
}

function showDemoProfile(worker) {
    selectedWorker = worker;
    const content = document.getElementById("demo-profile-content");
    content.replaceChildren();
    const heading = document.createElement("div");
    heading.className = "demo-profile-heading";
    const avatar = document.createElement("div");
    avatar.className = "demo-profile-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = worker.initials;
    const identity = document.createElement("div");
    const name = document.createElement("h2");
    name.textContent = worker.name;
    const skill = document.createElement("p");
    skill.textContent = `${worker.skill} · ${worker.location}`;
    identity.append(name, skill);
    heading.append(avatar, identity);

    const rating = document.createElement("p");
    rating.className = "demo-worker-rating";
    rating.textContent = `★ ${worker.rating} from ${worker.reviews} client reviews`;
    const description = document.createElement("p");
    description.className = "demo-profile-copy";
    description.textContent = worker.description;
    const metadata = document.createElement("div");
    metadata.className = "demo-profile-meta";
    for (const detail of [worker.price, "Verified sample profile", "Replies through GamSkills"]) {
        const item = document.createElement("span");
        item.textContent = detail;
        metadata.append(item);
    }
    const contactButton = document.createElement("button");
    contactButton.type = "button";
    contactButton.className = "demo-profile-contact";
    contactButton.textContent = "Contact this worker";
    contactButton.addEventListener("click", () => showDemoContact(worker));
    content.append(heading, rating, description, metadata, contactButton);
    profileDialog.showModal();
}

function showDemoContact(worker) {
    selectedWorker = worker;
    document.getElementById("demo-contact-name").textContent = worker.name;
    document.getElementById("demo-contact-message").value = "";
    document.getElementById("demo-contact-status").textContent = "";
    if (profileDialog.open) profileDialog.close();
    contactDialog.showModal();
}

async function initializeDemo() {
    try {
        const token = await verifyDemoLink();
        if (window.location.pathname !== "/portfolio-demo") {
            window.location.replace(`/portfolio-demo?key=${encodeURIComponent(token)}`);
            return;
        }
        document.body.hidden = false;
        document.getElementById("demo-search").addEventListener("submit", event => {
            event.preventDefault();
            renderDemoWorkers();
        });
        document.getElementById("demo-query").addEventListener("input", renderDemoWorkers);
        document.getElementById("demo-location").addEventListener("input", renderDemoWorkers);
        document.getElementById("demo-contact-form").addEventListener("submit", event => {
            event.preventDefault();
            if (!selectedWorker) return;
            document.getElementById("demo-contact-status").textContent =
                `Preview complete for ${selectedWorker.name}. No message was sent.`;
        });
        for (const closeButton of document.querySelectorAll("[data-close-dialog]")) {
            closeButton.addEventListener("click", () => closeButton.closest("dialog").close());
        }
        renderDemoWorkers();
    } catch (error) {
        showDemoAccessError(error);
    }
}

void initializeDemo();
