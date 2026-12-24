// A local record of the API keys this fork has added, for the usage card's
// account count and its "copy all keys" action.
//
// magpie stores a plugin's accounts in plugin-auth.json, one per sign-in,
// and its provider/key?allKeys refuses a signed-in account ("a signed-in
// account has no keys", keys.go). So the host can neither tell this plugin
// how many accounts it has nor hand their keys back for copying. The only
// place the count and the keys can come from is the plugin itself: every
// key authorize() or import() accepts is recorded here, and usage()/action()
// read this file.
//
// This file holds the keys in the clear (a copy needs the ones pasted
// back), so it is written 0o600 beside magpie's config, as plugin-auth.json
// is. It is a convenience for the card, not the source of truth: a key the
// user removed in magpie's own UI stays here until it is added again, and
// the count says how many this plugin recorded, not how many magpie holds.
// A key is kept once, in the order it was first seen.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function keysPath(options = {}) {
  if (options.keysFile) return options.keysFile;
  if (process.env.MEGASEEK_KEYS_FILE) return process.env.MEGASEEK_KEYS_FILE;
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(config, "magpie", "megaseek-plus-keys.json");
}

function readAll(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed?.keys)) return parsed.keys.filter((k) => typeof k === "string" && k);
  } catch {
    /* missing or unreadable: an empty list */
  }
  return [];
}

function writeAll(path, keys) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ keys }, null, 1) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // A list that cannot be written must never break a sign-in.
  }
}

// rememberKey records one key, once, at the end of the list.
export function rememberKey(path, key) {
  if (!path || typeof key !== "string" || !key) return;
  const keys = readAll(path);
  if (keys.includes(key)) return;
  keys.push(key);
  writeAll(path, keys);
}

// allKeys is every recorded key, in the order they were added.
export function allKeys(path) {
  return readAll(path);
}
