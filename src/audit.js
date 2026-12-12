// Hash-chained audit log.
//
// Every mandate decision and state transition — bought, refused, escalated,
// approved, settled — is appended to a SHA-256 hash chain. Each entry
// hashes its predecessor, so any third party holding the exported log can
// verify the chain and detect tampering without trusting the agent's
// private records. Settlement entries carry the payment reference (x402
// authorization nonce locally, transaction hash when settled on-chain),
// linking the audit trail to the payment itself.
//
// Same construction as the RadarPay audit log verified on Concordium.

import { createHash } from 'node:crypto';

const GENESIS_HASH = '0'.repeat(64);

function auditHash(e) {
  const canonical = [e.seq, e.mandateId, e.event, e.detail, e.at, e.prevHash].join('|');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export class AuditLog {
  constructor() {
    this.entries = [];
  }

  append(mandateId, event, detail) {
    const prev = this.entries[this.entries.length - 1];
    const entry = {
      seq: this.entries.length + 1,
      mandateId,
      event,
      detail: typeof detail === 'string' ? detail : JSON.stringify(detail),
      at: new Date().toISOString(),
      prevHash: prev ? prev.hash : GENESIS_HASH,
    };
    entry.hash = auditHash(entry);
    this.entries.push(entry);
    return entry;
  }

  head() {
    const last = this.entries[this.entries.length - 1];
    return last ? last.hash : GENESIS_HASH;
  }

  export() {
    return { entries: this.entries, head: this.head() };
  }
}

/**
 * Verifies a hash-chained audit log: sequence, linkage, and every entry
 * hash must recompute. Returns the first failing sequence number, if any.
 * Pure function — any holder of the exported log can run it.
 */
export function verifyAuditChain(entries) {
  let prev = GENESIS_HASH;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.seq !== i + 1 || e.prevHash !== prev || auditHash(e) !== e.hash) {
      return { ok: false, checked: i, failedSeq: e.seq };
    }
    prev = e.hash;
  }
  return { ok: true, checked: entries.length, head: prev };
}
