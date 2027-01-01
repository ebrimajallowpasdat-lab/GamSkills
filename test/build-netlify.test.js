"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const root = path.join(__dirname, "..");

test("Netlify build publishes the demo at its share-link path", () => {
    execFileSync(process.execPath, [path.join(root, "scripts", "build-netlify.js")], {
        cwd: root,
        stdio: "pipe"
    });

    const source = fs.readFileSync(path.join(root, "Pages", "demo.html"), "utf8");
    const published = fs.readFileSync(path.join(root, "dist", "portfolio-demo.html"), "utf8");
    assert.equal(published, source);
});
