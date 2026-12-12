// Mandate Desk agent: buys stock research under an owner mandate.
//
// For every purchase the agent:
//   1. requests the resource and reads the 402 PaymentRequirements,
//   2. evaluates the price/payee against the mandate BEFORE signing,
//   3. ALLOW            -> signs the x402 authorization and pays,
//      NEEDS_APPROVAL   -> queues it for the owner, signs nothing,
//      DENY             -> refuses, signs nothing,
//   4. appends the decision (and settlement, when paid) to the
//      hash-chained audit log,
//   5. composes a cited brief from what it bought.
//
// The agent holds no trading permission and never places trades.

import { evaluate, recordSpend, fmtUsdc, mandateSummary } from './mandate.js';
import { AuditLog, verifyAuditChain } from './audit.js';
import { signPayment, encodePaymentHeader } from './x402.js';

export class MandateDeskAgent {
  constructor({ account, mandate, audit = new AuditLog() }) {
    this.account = account;
    this.mandate = mandate;
    this.audit = audit;
    this.approvalQueue = [];
    this.purchases = [];
    this.audit.append(mandate.id, 'mandate-created', mandateSummary(mandate));
  }

  /**
   * Attempt one research purchase.
   * Returns { status: 'purchased' | 'needs-approval' | 'denied', ... }.
   */
  async buyResearch(url) {
    const first = await fetch(url);
    if (first.status !== 402) {
      throw new Error(`expected HTTP 402 from ${url}, got ${first.status}`);
    }
    const requirements = await first.json();
    const requirement = requirements.accepts?.[0];
    if (!requirement) throw new Error('402 response carried no accepts[] entry');
    const amountMicro = BigInt(requirement.amount);

    const { decision, reasons } = evaluate(this.mandate, {
      payTo: requirement.payTo,
      amountMicro,
    });
    this.audit.append(this.mandate.id, 'gate', {
      url,
      amount: fmtUsdc(amountMicro),
      payTo: requirement.payTo,
      decision,
      reasons,
    });

    if (decision === 'DENY') {
      return { status: 'denied', decision, reasons, amountMicro };
    }
    if (decision === 'NEEDS_APPROVAL') {
      const item = {
        id: `approval-${this.approvalQueue.length + 1}`,
        url,
        requirement,
        amountMicro,
        reasons,
        queuedAt: new Date().toISOString(),
        state: 'pending',
      };
      this.approvalQueue.push(item);
      this.audit.append(this.mandate.id, 'escalated', {
        approvalId: item.id,
        url,
        amount: fmtUsdc(amountMicro),
        reasons,
      });
      return { status: 'needs-approval', decision, reasons, amountMicro, approvalId: item.id };
    }
    return this.#pay(url, requirement, amountMicro);
  }

  /** Owner approves a queued purchase; only then does the agent sign. */
  async approve(approvalId) {
    const item = this.approvalQueue.find((q) => q.id === approvalId);
    if (!item) throw new Error(`unknown approval id ${approvalId}`);
    if (item.state !== 'pending') throw new Error(`approval ${approvalId} is ${item.state}`);
    // Re-check the hard limits at approval time: expiry, allowlist, budget.
    // (The auto-approve limit is the one thing owner approval overrides.)
    const { decision, reasons } = evaluate(this.mandate, {
      payTo: item.requirement.payTo,
      amountMicro: item.amountMicro,
    });
    if (decision === 'DENY') {
      item.state = 'denied';
      this.audit.append(this.mandate.id, 'approval-denied', { approvalId, reasons });
      return { status: 'denied', decision, reasons, amountMicro: item.amountMicro };
    }
    item.state = 'approved';
    this.audit.append(this.mandate.id, 'approved', {
      approvalId,
      amount: fmtUsdc(item.amountMicro),
      by: this.mandate.owner,
    });
    return this.#pay(item.url, item.requirement, item.amountMicro);
  }

  async #pay(url, requirement, amountMicro) {
    const payload = await signPayment(this.account, requirement);
    const res = await fetch(url, {
      headers: { 'x-payment': encodePaymentHeader(payload) },
    });
    const body = await res.json();
    if (res.status !== 200) {
      this.audit.append(this.mandate.id, 'payment-failed', {
        url,
        amount: fmtUsdc(amountMicro),
        httpStatus: res.status,
        error: body.error ?? 'unknown',
      });
      throw new Error(`payment failed (${res.status}): ${body.error ?? 'unknown error'}`);
    }
    recordSpend(this.mandate, amountMicro);
    const purchase = {
      url,
      amountMicro,
      settlement: body.settlement,
      research: body.research,
      boughtAt: new Date().toISOString(),
    };
    this.purchases.push(purchase);
    this.audit.append(this.mandate.id, 'settled', {
      url,
      amount: fmtUsdc(amountMicro),
      settlementMode: body.settlement.mode,
      txHash: body.settlement.txHash ?? null,
      nonce: body.settlement.nonce ?? null,
      budgetRemaining: fmtUsdc(this.mandate.budgetCapMicro - this.mandate.spentMicro),
    });
    return { status: 'purchased', decision: 'ALLOW', amountMicro, ...purchase };
  }

  verifyAudit() {
    return verifyAuditChain(this.audit.entries);
  }

  /** Cited brief composed only from purchased research. */
  composeBrief() {
    const lines = [
      `# Mandate Desk brief`,
      ``,
      `Mandate: budget ${fmtUsdc(this.mandate.budgetCapMicro)}, ` +
        `auto-approve up to ${fmtUsdc(this.mandate.autoApproveLimitMicro)}, ` +
        `spent ${fmtUsdc(this.mandate.spentMicro)}, expires ${this.mandate.expiresAt}.`,
      ``,
    ];
    for (const p of this.purchases) {
      const r = p.research;
      lines.push(`## ${r.symbol} (${r.tier}, paid ${fmtUsdc(p.amountMicro)})`);
      if (r.referencePrice) {
        lines.push(
          `- Reference price: $${r.referencePrice.close} as of ${r.referencePrice.date} ${r.referencePrice.time ?? ''} UTC ` +
            `(${r.referencePrice.note}). Source: ${r.referencePrice.source}`,
        );
      } else {
        lines.push(`- Reference price: could not verify (quote source unreachable).`);
      }
      lines.push(`- Market: ${r.market.exchange} ${r.market.status} (${r.market.session}; ${r.market.caveat}).`);
      for (const note of r.tokenizationNotes ?? []) lines.push(`- ${note}`);
      lines.push(`- Not verified: ${r.notVerified.join('; ')}.`);
      lines.push(``);
    }
    const pending = this.approvalQueue.filter((q) => q.state === 'pending');
    if (pending.length) {
      lines.push(`## Waiting for owner approval`);
      for (const q of pending) {
        lines.push(`- ${q.id}: ${q.url} at ${fmtUsdc(q.amountMicro)} — ${q.reasons.join('; ')}`);
      }
      lines.push(``);
    }
    const check = this.verifyAudit();
    lines.push(
      `Audit log: ${check.checked} entries, hash chain ${check.ok ? 'VERIFIED' : 'BROKEN'}, head ${this.audit.head().slice(0, 16)}…`,
    );
    return lines.join('\n');
  }
}
