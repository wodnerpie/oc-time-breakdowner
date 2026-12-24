#!/usr/bin/env node
// Copies this package's Desktop dashboard (gui/) into OpenCode Desktop's per-user plugin
// folder. This is only needed when the desktop half was not adopted automatically from the
// installed OpenCode plugin package (it normally is, through the package's "./gui-experimental"
// export); it also helps when trying the dashboard from a local checkout.
//
//   node scripts/install.mjs [--channel stable] [--dir <desktop-data-dir>] [--dry-run]
//   node scripts/install.mjs --uninstall
//
// The desktop folder holds "plugins/<id>/" with the files the Desktop plugin host loads
// (plugin.toml + js/json/html/css/svg files, nothing executable). The first launch after
// installing or updating asks you to enable the plugin and lists the single capability it
// uses: "server-rpc".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ID = "oc-time-breakdowner";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const guiDir = path.resolve(__dirname, "..", "gui");

function parseArgs(argv) {
    const opts = { channel: "stable", dir: null, uninstall: false, dryRun: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--uninstall") opts.uninstall = true;
        else if (arg === "--dry-run") opts.dryRun = true;
        else if (arg === "--help" || arg === "-h") opts.help = true;
        else if (arg === "--channel") opts.channel = String(argv[++i] || "stable").toLowerCase();
        else if (arg === "--dir") opts.dir = argv[++i];
        else {
            console.error(`Unknown argument: ${arg}`);
            process.exit(2);
        }
    }
    return opts;
}

function desktopDataCandidates(channel) {
    const suffix = channel === "default" || channel === "none" ? "" : `.${channel}`;
    const home = os.homedir();
    const out = [];
    if (process.platform === "win32") {
        const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
        out.push(path.join(appData, `rune-opencode${suffix}`));
        if (suffix) out.push(path.join(appData, "rune-opencode"));
    } else if (process.platform === "darwin") {
        out.push(path.join(home, "Library", "Application Support", `rune-opencode${suffix}`));
        if (suffix) out.push(path.join(home, "Library", "Application Support", "rune-opencode"));
    } else {
        const configHome = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
        out.push(path.join(configHome, `rune-opencode${suffix}`));
        if (suffix) out.push(path.join(configHome, "rune-opencode"));
    }
    return out;
}

function resolveDataDir(opts) {
    if (opts.dir) return path.resolve(opts.dir);
    const candidates = desktopDataCandidates(opts.channel);
    const existing = candidates.find((dir) => fs.existsSync(dir));
    return existing || candidates[0];
}

function fail(message) {
    console.error(`error: ${message}`);
    process.exit(1);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
    console.log(`Usage: node scripts/install.mjs [options]

Options:
  --channel <stable|beta|dev|default>  Desktop release channel folder to target (default: stable)
  --dir <path>                         Explicit Desktop data folder (the one that contains "plugins/")
  --dry-run                            Show what would be copied or removed
  --uninstall                          Remove the dashboard plugin from the Desktop data folder
  -h, --help                           Show this help`);
    process.exit(0);
}

if (!fs.existsSync(guiDir)) fail(`gui folder not found next to this script (${guiDir})`);
const dataDir = resolveDataDir(opts);
const targetDir = path.join(dataDir, "plugins", PLUGIN_ID);

if (opts.uninstall) {
    console.log(`Desktop data folder: ${dataDir}`);
    console.log(`Removing ${targetDir}`);
    if (!opts.dryRun && fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    console.log(opts.dryRun ? "dry run: nothing changed" : "Done. Restart OpenCode Desktop (or reload plugins in Settings > Extensions > Plugins).");
    process.exit(0);
}

const allowed = new Set([".js", ".json", ".html", ".css", ".svg", ".toml", ".ts"]);
const files = fs
    .readdirSync(guiDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && (entry.name === "plugin.toml" || allowed.has(path.extname(entry.name).toLowerCase())))
    .map((entry) => entry.name);

if (!files.includes("plugin.toml") || !files.includes("init.js")) fail("gui/ is missing plugin.toml or init.js");
const totalBytes = files.reduce((sum, name) => sum + fs.statSync(path.join(guiDir, name)).size, 0);
if (totalBytes > 16 * 1024 * 1024) fail("gui/ exceeds the Desktop plugin size limit of 16 MiB");

console.log(`Source: ${guiDir}`);
console.log(`Target: ${targetDir}`);
console.log(`Files:  ${files.sort().join(", ")} (${(totalBytes / 1024).toFixed(1)} KiB)`);

if (!opts.dryRun) {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of files) fs.copyFileSync(path.join(guiDir, name), path.join(targetDir, name));
    console.log("Copied.");
}

console.log(`
Next steps:
  1. Start (or restart) OpenCode Desktop. It lists the new plugin and asks you to enable it;
     the only capability it requests is "server-rpc" (calling this package's server plugin).
  2. Open the dashboard from the titlebar "Time" pill, the command palette
     ("Time Breakdowner: Open dashboard", Ctrl/Cmd+Alt+T) or the /timebreakdowner slash command.
  3. For the session side panel: open the side panel region, press "+" and choose "Time Breakdowner".
     (Or run "Time Breakdowner: Toggle side panel" from the command palette.)

The desktop half needs the server half ("oc-time-breakdowner") enabled in OpenCode. If you installed
this package as an OpenCode plugin, Desktop normally adopts the dashboard from it automatically and
this script is not needed.`);
