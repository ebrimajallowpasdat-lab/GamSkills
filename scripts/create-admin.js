"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline/promises");
const { DatabaseSync } = require("node:sqlite");

const databasePath = process.env.DATABASE_PATH || path.join(__dirname, "..", "data", "gamskills.sqlite");
fs.mkdirSync(path.dirname(databasePath), { recursive: true });
const database = new DatabaseSync(databasePath);

async function readHidden(question) {
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
        throw new Error("Run this command from an interactive terminal so the password can be entered privately.");
    }
    process.stdout.write(question);
    process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    let value = "";
    try {
        return await new Promise((resolve, reject) => {
            function onData(chunk) {
                for (const character of chunk) {
                    if (character === "\u0003") {
                        reject(new Error("Admin setup cancelled."));
                        return;
                    }
                    if (character === "\r" || character === "\n") {
                        process.stdin.off("data", onData);
                        process.stdout.write("\n");
                        resolve(value);
                        return;
                    }
                    if (character === "\u007f" || character === "\b") {
                        value = value.slice(0, -1);
                    } else if (character >= " ") {
                        value += character;
                    }
                }
            }
            process.stdin.on("data", onData);
        });
    } finally {
        process.stdin.setRawMode(false);
    }
}

async function main() {
    database.exec(`
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            phone TEXT NOT NULL UNIQUE,
            password_salt TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('client', 'worker')),
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS admins (
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            admin_level TEXT NOT NULL DEFAULT 'owner'
                CHECK (admin_level IN ('owner', 'moderator'))
        );
    `);
    const adminColumns = new Set(database.prepare("PRAGMA table_info(admins)").all().map(column => column.name));
    if (!adminColumns.has("admin_level")) {
        database.exec(`
            ALTER TABLE admins
            ADD COLUMN admin_level TEXT NOT NULL DEFAULT 'owner'
                CHECK (admin_level IN ('owner', 'moderator'))
        `);
    }
    if (database.prepare("SELECT 1 FROM admins WHERE admin_level = 'owner'").get()) {
        throw new Error("An owner admin already exists. Sign in and use the admin page to add minor admins.");
    }

    const terminal = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    let phone;
    try {
        phone = (await terminal.question("Administrator phone number: ")).trim().replace(/[\s()-]/g, "");
    } finally {
        terminal.close();
    }
    if (!/^\+?\d{7,15}$/.test(phone)) {
        throw new Error("Enter a valid phone number (7 to 15 digits).");
    }
    const password = await readHidden("Administrator password (minimum 12 characters): ");
    const confirmation = await readHidden("Confirm password: ");
    if (password.length < 12) throw new Error("Admin passwords must be at least 12 characters.");
    if (password !== confirmation) throw new Error("Passwords do not match.");

    const salt = crypto.randomBytes(16).toString("hex");
    const passwordHash = crypto.scryptSync(password, salt, 64).toString("hex");
    try {
        database.exec("BEGIN");
        const user = database.prepare(`
            INSERT INTO users (name, phone, password_salt, password_hash, role, created_at)
            VALUES (?, ?, ?, ?, 'client', ?)
        `).run("GamSkills Administrator", phone, salt, passwordHash, Date.now());
        database.prepare("INSERT INTO admins (user_id, created_at, admin_level) VALUES (?, ?, 'owner')")
            .run(Number(user.lastInsertRowid), Date.now());
        database.exec("COMMIT");
    } catch (error) {
        database.exec("ROLLBACK");
        if (database.prepare("SELECT 1 FROM users WHERE phone = ?").get(phone)) {
            throw new Error("That phone number already has an account. Use another admin phone number.");
        }
        throw error;
    }
    console.log(`Administrator account created for ${phone}. Sign in at /Pages/login_form.html.`);
}

main()
    .catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    })
    .finally(() => database.close());
