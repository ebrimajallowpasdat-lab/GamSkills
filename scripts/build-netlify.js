"use strict";

const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const output = path.join(root, "dist");
fs.mkdirSync(output, { recursive: true });
fs.copyFileSync(path.join(root, "index.html"), path.join(output, "index.html"));
for (const directory of ["Pages", "beta-app", "colors", "images", "javascript", "video"]) {
    fs.cpSync(path.join(root, directory), path.join(output, directory), { recursive: true });
}
fs.copyFileSync(path.join(root, "Pages", "demo.html"), path.join(output, "portfolio-demo.html"));
