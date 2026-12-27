"use strict";

const crypto = require("node:crypto");
const readline = require("node:readline/promises");
const { createClient } = require("@supabase/supabase-js");

async function readHidden(question) {
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
        throw new Error("Run this command from an interactive terminal to enter secrets privately.");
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
                        process.stdin.off("data", onData);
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
    const terminal = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    let projectUrl;
    let phone;
    try {
        projectUrl = process.env.SUPABASE_URL ||
            (await terminal.question("Supabase project URL: ")).trim();
        phone = (await terminal.question("Owner phone number: ")).trim().replace(/[\s()-]/g, "");
    } finally {
        terminal.close();
    }
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(projectUrl)) {
        throw new Error("Enter the HTTPS project URL shown in Supabase project settings.");
    }
    if (!/^\+?\d{7,15}$/.test(phone)) {
        throw new Error("Enter a valid phone number (7 to 15 digits).");
    }

    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY ||
        await readHidden("Supabase service-role key (input hidden): ");
    if (!serviceRoleKey) throw new Error("A Supabase service-role key is required.");
    const supabase = createClient(projectUrl, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false }
    });
    const { data: existingOwner, error: ownerError } = await supabase
        .from("admins")
        .select("user_id")
        .eq("admin_level", "owner")
        .limit(1)
        .maybeSingle();
    if (ownerError) throw new Error(`Could not check Supabase schema: ${ownerError.message}`);
    if (existingOwner) throw new Error("An owner already exists in this Supabase project.");

    const password = await readHidden("Owner password (minimum 12 characters): ");
    const confirmation = await readHidden("Confirm owner password: ");
    if (password.length < 12) throw new Error("Admin passwords must be at least 12 characters.");
    if (password !== confirmation) throw new Error("Passwords do not match.");

    const salt = crypto.randomBytes(16).toString("hex");
    const passwordHash = crypto.scryptSync(password, salt, 64).toString("hex");
    const { data: account, error: insertUserError } = await supabase
        .from("users")
        .insert({
            name: "GamSkills Administrator",
            phone,
            password_salt: salt,
            password_hash: passwordHash,
            role: "client",
            created_at: Date.now()
        })
        .select("id")
        .single();
    if (insertUserError) {
        if (insertUserError.code === "23505") {
            throw new Error("That phone number already has an account in Supabase.");
        }
        throw new Error(`Could not create owner account: ${insertUserError.message}`);
    }
    const { error: insertAdminError } = await supabase.from("admins").insert({
        user_id: account.id,
        created_at: Date.now(),
        admin_level: "owner"
    });
    if (insertAdminError) {
        const { error: cleanupError } = await supabase.from("users").delete().eq("id", account.id);
        if (cleanupError) {
            throw new Error(`Owner setup failed and cleanup also failed: ${insertAdminError.message}; ${cleanupError.message}`);
        }
        throw new Error(`Could not grant owner access: ${insertAdminError.message}`);
    }
    console.log(`Supabase owner account created for ${phone}.`);
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
