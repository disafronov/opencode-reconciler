// Ledger helpers shared by the dispatch automations.
//
// A missing file is a fresh start; a corrupt or wrongly shaped one is an error:
// silently replacing it would forget which stamps were delivered and start the
// same work again.
function readLedger(file) {
  let raw;
  try {
    raw = require("node:fs").readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return {};
    throw new Error("ledger unreadable: " + (err && err.message ? err.message : err));
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error("ledger corrupt: " + (err && err.message ? err.message : err));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ledger corrupt: expected an object");
  }
  if (parsed.processed !== undefined) {
    const processed = parsed.processed;
    if (!processed || typeof processed !== "object" || Array.isArray(processed)) {
      throw new Error("ledger corrupt: processed must be an object");
    }
    for (const [key, value] of Object.entries(processed)) {
      if (typeof value !== "string") throw new Error("ledger corrupt: processed[" + key + "] must be a string");
    }
  }
  return parsed;
}

// Publish the ledger atomically: a reader (or a crash) never sees a partial
// file, and a failed write leaves the previous ledger untouched.
function writeLedgerAtomic(file, ledger) {
  const fs = require("node:fs");
  fs.mkdirSync(require("node:path").dirname(file), { recursive: true });
  const temp = file + ".tmp." + Date.now();
  try {
    fs.writeFileSync(temp, JSON.stringify(ledger, null, 1) + "\n");
    fs.renameSync(temp, file);
  } catch (err) {
    try {
      fs.unlinkSync(temp);
    } catch (ignored) {
      // Nothing to clean up.
    }
    throw err;
  }
}
