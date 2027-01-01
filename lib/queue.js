// Queue contract shared by the pollers and the dispatcher.
//
// A poller owns a pending queue in its automation state; the dispatcher drains it
// and, being the only writer of the delivery ledger, publishes the
// acknowledgements in its own automation output. Both sides agree here on the
// entry identity (key + activity stamp), the two exchange documents (the
// dispatcher's acknowledgements and the poller's status), the admission budget and
// its accounting, so the contract is implemented once.
//
// The library is pure: it never touches the filesystem, the network or the
// tool objects, so it runs unchanged inside a code automation (poller) and a
// shell automation (dispatcher).

const PROTOCOL_VERSION = 1;
// The automation output is capped at 32 KiB; keep headroom for the wrapper.
const ACK_BUDGET_BYTES = 30000;
// Admission budget for one poller's pending queue.
const QUEUE_BUDGET_BYTES = 20000;

// UTF-8 byte length, the unit the output limit is measured in. The sandboxes
// do not guarantee Buffer or TextEncoder, so count code points directly.
function utf8Length(text) {
  let bytes = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

// Serialized size of any value, the unit every budget here is measured in.
function jsonBytes(value) {
  const text = JSON.stringify(value);
  return text === undefined ? 0 : utf8Length(text);
}

// Ordering key of a queued entry: the stamp of the activity it was queued for.
// ISO 8601 UTC stamps compare chronologically as strings; an entry without a
// usable stamp is not deliverable and sorts after the stamped ones.
function pendingAge(entry) {
  const stamp = entry && typeof entry.stamp === "string" ? entry.stamp : "";
  return stamp || "\uffff";
}

// The identity of a queued entry: its key plus the stamp of the activity it
// was queued for. An entry without both is not deliverable work.
function queueIdentity(entry) {
  if (!entry || typeof entry.key !== "string" || !entry.key) return null;
  if (typeof entry.stamp !== "string" || !entry.stamp) return null;
  return { key: entry.key, stamp: entry.stamp };
}

// The last JSON object line of an automation output. The runtime wraps the
// output itself (an exit code for a shell automation, the delivery target for a
// code automation) and diagnostics may follow the protocol line, so the last
// parsable line is the document - never the whole string.
function lastProtocolLine(output) {
  if (typeof output !== "string") return null;
  const lines = output.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch (err) {
      // A diagnostic line, not a protocol document.
    }
  }
  return null;
}

// The acknowledgement document inside a dispatcher output. Returns null when
// nothing valid is found: a missing, truncated or foreign output keeps every
// queue.
function parseQueueAcks(output) {
  const value = lastProtocolLine(output);
  if (!value || value.version !== PROTOCOL_VERSION || !value.ack ||
      typeof value.ack !== "object" || Array.isArray(value.ack)) return null;
  return value.ack;
}

// The status document a poller publishes last in its output: whether its pass
// completed, and the queue figures the dispatcher synchronizes with.
function parsePollerStatus(output) {
  const value = lastProtocolLine(output);
  if (!value || value.version !== PROTOCOL_VERSION || typeof value.ok !== "boolean") return null;
  return value;
}

// The dispatcher's acknowledgement document: per poller, the stamp of every queue
// entry it delivered. It is the only state a poller needs from the dispatcher.
function dispatcherAckDocument(ack) {
  const source = ack && typeof ack === "object" && !Array.isArray(ack) ? ack : {};
  return JSON.stringify({ version: PROTOCOL_VERSION, ack: source });
}

// The poller's status document: the minimum a dispatcher needs to interpret the
// poller without reading its state - whether the pass failed, whether the
// poller stopped itself deliberately, the queue admission budget, and why a
// pass that deferred work did not drain its backlog. It is deliberately not a
// dump of the poller state, which stays authoritative for the queue itself.
function pollerStatusDocument(status) {
  const source = status && typeof status === "object" && !Array.isArray(status) ? status : {};
  const budget = Number(source.queueBudget);
  const incomplete = typeof source.incomplete === "string" ? source.incomplete.trim().slice(0, 200) : "";
  const document = {
    version: PROTOCOL_VERSION,
    // Pessimistic defaults: a missing value must never read as healthy.
    ok: source.ok === true,
    stopped: source.stopped === true,
    queueBudget: budget > 0 ? budget : QUEUE_BUDGET_BYTES
  };
  // Present only when a pass cut work short, so a normal pass keeps the
  // minimal document unchanged.
  if (incomplete) document.incomplete = incomplete;
  if (source.budgetExhausted === true) document.budgetExhausted = true;
  return JSON.stringify(document);
}

// One poller's slice of the document: key -> stamp, validated.
function queueAcksFor(ack, name) {
  const own = ack && typeof ack === "object" && !Array.isArray(ack) ? ack[name] : null;
  if (!own || typeof own !== "object" || Array.isArray(own)) return {};
  const acks = {};
  for (const [key, stamp] of Object.entries(own)) {
    if (typeof stamp === "string" && stamp) acks[key] = stamp;
  }
  return acks;
}

// The poller side of the contract: its persisted queue plus the acknowledgements
// the dispatcher published. Constructing it prunes exactly the acknowledged entries;
// enqueue() enforces the admission budget; toState() returns the sections the
// poller persists.
class PollerQueue {
  // name: this poller's automation name; state: its persisted state (or null);
  // dispatcherOutput: the dispatcher's last automation output (or null).
  constructor(name, state, dispatcherOutput) {
    this.name = String(name || "");
    const source = state && typeof state === "object" && !Array.isArray(state) ? state : {};
    this.budget = Number(source.queueBudget) > 0 ? Number(source.queueBudget) : QUEUE_BUDGET_BYTES;
    this.entries = new Map();
    this.pruned = 0;
    // An exact key and stamp match is a delivery the dispatcher recorded; anything
    // else stays queued untouched (lost, stale and corrupt ACKs alike).
    const acks = queueAcksFor(parseQueueAcks(dispatcherOutput), this.name);
    for (const entry of Array.isArray(source.pending) ? source.pending : []) {
      const identity = queueIdentity(entry);
      if (identity && acks[identity.key] === identity.stamp) {
        this.pruned += 1;
        continue;
      }
      // A keyless entry is kept: the dispatcher validates and reports it.
      const key = entry && typeof entry.key === "string" && entry.key ? entry.key : "\u0000" + this.entries.size;
      this.entries.set(key, entry);
    }
  }

  // The queued entry for a key, or undefined.
  get(key) {
    return this.entries.get(key);
  }

  // Every queued entry, in queue order.
  all() {
    return [...this.entries.values()];
  }

  // Keep only the entries the predicate accepts (retention of uninspected work,
  // tracking, review epochs).
  retain(predicate) {
    for (const [key, entry] of this.entries) {
      if (!predicate(entry, key)) this.entries.delete(key);
    }
  }

  // Serialized size of the queue, array wrapper included: the admission check
  // protects the actual state the runtime persists, not a sum of entries.
  pressure() {
    const bytes = jsonBytes(this.all());
    return { bytes, budget: this.budget, ratio: this.budget > 0 ? bytes / this.budget : 0 };
  }

  // Admit a new or replacement entry while the queue stays inside its budget.
  // The caller defers the item entirely when this returns false: the old entry
  // and its stamps are preserved.
  enqueue(entry) {
    const identity = queueIdentity(entry);
    if (!identity) return false;
    const replaced = this.entries.get(identity.key);
    const current = this.pressure().bytes;
    const bytes = jsonBytes(entry);
    const next = replaced
      ? current - jsonBytes(replaced) + bytes
      : current + bytes + (this.entries.size > 0 ? 1 : 0);
    if (next > this.budget) return false;
    this.entries.set(identity.key, entry);
    return true;
  }

  // The state sections this queue owns; the caller merges them into its result.
  toState() {
    return { pending: this.all(), queueBudget: this.budget };
  }
}

// The dispatcher side of the contract: every poller queue plus the delivery ledger.
// pending() is the work list, acknowledge() records a delivery, pressure()
// feeds the queue report and toOutput() is the acknowledgement document for the
// pollers' next runs.
class DispatcherQueue {
  // pollers: the automation records named poller-*; ledger: the parsed dispatcher
  // ledger (delivered stamps plus the acknowledgement rotation cursor).
  constructor(pollers, ledger) {
    this.pollers = Array.isArray(pollers) ? pollers.slice() : [];
    const source = ledger && typeof ledger === "object" && !Array.isArray(ledger) ? ledger : {};
    this.processed = source.processed && typeof source.processed === "object" && !Array.isArray(source.processed)
      ? source.processed
      : {};
    this.ackCursor = Number.isSafeInteger(source.ackCursor) && source.ackCursor >= 0 ? source.ackCursor : 0;
    // Whether the ledger has to be written: a delivery or a moved cursor.
    this.changed = false;
  }

  // Every queued item the dispatcher may act on, oldest activity first. The
  // poller and its queue order only break ties: the order entries were
  // discovered is not the age of the work, and a bounded number of starts per
  // pass must go to the oldest queued activity. A poller with a corrupt state
  // is skipped, never allowed to stop the others.
  pending() {
    const items = [];
    for (const poller of this.pollers) {
      const state = poller.state && typeof poller.state === "object" ? poller.state : {};
      if (state.pending !== undefined && !Array.isArray(state.pending)) continue;
      for (const entry of state.pending || []) items.push({ poller, entry });
    }
    return items
      .map((item, index) => ({ item, index, age: pendingAge(item.entry) }))
      .sort((left, right) =>
        (left.age < right.age ? -1 : left.age > right.age ? 1 : 0) || left.index - right.index)
      .map(({ item }) => item);
  }

  // Pollers whose queue cannot be read; each one is left untouched.
  problems() {
    return this.pollers
      .filter((poller) => poller.state && poller.state.pending !== undefined && !Array.isArray(poller.state.pending))
      .map((poller) => String(poller.name || ""));
  }

  // Whether this exact entry was already delivered.
  acknowledged(poller, entry) {
    const identity = queueIdentity(entry);
    return Boolean(identity) && this.processed[poller.name + "|" + identity.key] === identity.stamp;
  }

  // Record a delivered (or source-acknowledged) entry.
  acknowledge(poller, entry) {
    const identity = queueIdentity(entry);
    if (!identity) return false;
    this.processed[poller.name + "|" + identity.key] = identity.stamp;
    this.changed = true;
    return true;
  }

  // Queue pressure per poller: the serialized queue against its published
  // budget, plus what identifies the situation for a deduplicated report. The
  // poller's own status document (its last output) is preferred for the budget
  // and the health of its last pass, so both automations synchronize through
  // their outputs while the state stays authoritative for the queue itself.
  pressure() {
    const records = [];
    for (const poller of this.pollers) {
      const state = poller.state && typeof poller.state === "object" ? poller.state : {};
      const pending = Array.isArray(state.pending) ? state.pending : [];
      if (pending.length === 0) continue;
      const status = parsePollerStatus(poller.lastOutput);
      const budget = Number(status && status.queueBudget) > 0
        ? Number(status.queueBudget)
        : Number(state.queueBudget) > 0 ? Number(state.queueBudget) : QUEUE_BUDGET_BYTES;
      const bytes = jsonBytes(pending);
      const delivered = pending.filter((entry) => this.acknowledged(poller, entry));
      records.push({
        poller: String(poller.name || ""),
        entries: pending.length,
        bytes,
        budget,
        ratio: bytes / budget,
        delivered: delivered.length,
        oldestDelivered: delivered.length > 0 ? String(delivered[0].key || "") : "none",
        // null: the poller never published a status under this contract.
        pollerOk: status ? status.ok !== false : null,
        pollerStopped: status ? status.stopped === true : false,
        // The reason a pass deferred work, or null when it drained its batch.
        pollerIncomplete: status && typeof status.incomplete === "string" && status.incomplete ? status.incomplete : null
      });
    }
    return records;
  }

  // The ledger sections this queue owns.
  toLedger() {
    return { processed: this.processed, ackCursor: this.ackCursor };
  }

  // The acknowledgement document for this pass, as one protocol line and a
  // rotating slice within the output budget. An empty document is published
  // too: it clears a previous slice, and a stale acknowledgement is harmless
  // anyway because every poller only prunes an exact key and stamp match.
  toOutput() {
    const all = [];
    const ordered = this.pollers.slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const poller of ordered) {
      const state = poller.state && typeof poller.state === "object" ? poller.state : {};
      for (const entry of Array.isArray(state.pending) ? state.pending : []) {
        if (this.acknowledged(poller, entry)) all.push({ poller: String(poller.name || ""), key: entry.key, stamp: entry.stamp });
      }
    }
    if (all.length === 0) {
      if (this.ackCursor !== 0) this.changed = true;
      this.ackCursor = 0;
      return dispatcherAckDocument({});
    }
    const start = this.ackCursor % all.length;
    const ack = {};
    let emitted = 0;
    for (let offset = 0; offset < all.length; offset += 1) {
      const item = all[(start + offset) % all.length];
      ack[item.poller] = ack[item.poller] || {};
      ack[item.poller][item.key] = item.stamp;
      // Always publish at least one entry: one entry larger than the budget
      // must not wedge the rotation.
      if (emitted > 0 && jsonBytes({ version: PROTOCOL_VERSION, ack }) > ACK_BUDGET_BYTES) {
        delete ack[item.poller][item.key];
        if (Object.keys(ack[item.poller]).length === 0) delete ack[item.poller];
        break;
      }
      emitted += 1;
    }
    const next = (start + emitted) % all.length;
    if (next !== this.ackCursor) this.changed = true;
    this.ackCursor = next;
    return dispatcherAckDocument(ack);
  }
}
