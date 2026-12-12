// Mandate Desk — mandate + gate engine.
//
// Ported from the RadarPay policy engine (ERC-8004 + x402, verified
// end-to-end on Concordium testnet: 1 CCD ALLOW / 3 CCD NEEDS_APPROVAL).
// The discipline is unchanged: a payment may only be signed when the gate
// returns ALLOW. NEEDS_APPROVAL blocks autonomous signing and queues the
// purchase for the human owner. DENY blocks outright.
//
// A mandate is the owner's standing instruction to the agent:
//   - budgetCapMicro:       total USDC the agent may spend (micro-USDC)
//   - autoApproveLimitMicro: largest single purchase allowed without a human
//   - allowlist:            research providers (name + payTo) it may pay
//   - expiresAt:            after this instant the mandate is void
//
// Amounts are micro-USDC (1 USDC = 1_000_000 micro-USDC), matching the
// 6-decimal USDC asset used by x402 on Base.

export const MICRO = 1_000_000n;
export const usdc = (n) => BigInt(Math.round(n * 1_000_000));
export const fmtUsdc = (micro) => `$${(Number(micro) / 1_000_000).toFixed(2)}`;

let mandateSeq = 0;

export function createMandate({ owner, budgetCapMicro, autoApproveLimitMicro, allowlist, expiresAt }) {
  if (!owner) throw new Error('mandate requires an owner');
  if (budgetCapMicro <= 0n) throw new Error('budget cap must be positive');
  if (autoApproveLimitMicro < 0n || autoApproveLimitMicro > budgetCapMicro) {
    throw new Error('auto-approve limit must be within the budget cap');
  }
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    throw new Error('mandate requires at least one allowlisted provider');
  }
  return {
    id: `mandate-${++mandateSeq}`,
    owner,
    budgetCapMicro,
    autoApproveLimitMicro,
    allowlist: allowlist.map((p) => ({ name: p.name, payTo: p.payTo.toLowerCase() })),
    expiresAt: new Date(expiresAt).toISOString(),
    spentMicro: 0n,
    createdAt: new Date().toISOString(),
  };
}

export function remainingMicro(mandate) {
  return mandate.budgetCapMicro - mandate.spentMicro;
}

/**
 * Evaluate one proposed purchase against the mandate.
 * Returns { decision: 'ALLOW' | 'NEEDS_APPROVAL' | 'DENY', reasons: [] }.
 * Pure: does not mutate the mandate. Call recordSpend() only after a
 * purchase actually settles.
 */
export function evaluate(mandate, { payTo, amountMicro, now = new Date() }) {
  const reasons = [];
  if (now.getTime() >= new Date(mandate.expiresAt).getTime()) {
    return { decision: 'DENY', reasons: [`mandate expired at ${mandate.expiresAt}`] };
  }
  const provider = mandate.allowlist.find((p) => p.payTo === payTo.toLowerCase());
  if (!provider) {
    return { decision: 'DENY', reasons: [`payee ${payTo} is not on the mandate allowlist`] };
  }
  if (amountMicro <= 0n) {
    return { decision: 'DENY', reasons: ['amount must be positive'] };
  }
  if (amountMicro > remainingMicro(mandate)) {
    return {
      decision: 'DENY',
      reasons: [
        `amount ${fmtUsdc(amountMicro)} exceeds remaining mandate budget ${fmtUsdc(remainingMicro(mandate))}`,
      ],
    };
  }
  if (amountMicro > mandate.autoApproveLimitMicro) {
    reasons.push(
      `amount ${fmtUsdc(amountMicro)} exceeds auto-approve limit ${fmtUsdc(mandate.autoApproveLimitMicro)}`,
    );
    return { decision: 'NEEDS_APPROVAL', reasons };
  }
  reasons.push(
    `within mandate: allowlisted provider "${provider.name}", ` +
      `${fmtUsdc(amountMicro)} <= auto-approve limit ${fmtUsdc(mandate.autoApproveLimitMicro)}, ` +
      `budget remaining after purchase ${fmtUsdc(remainingMicro(mandate) - amountMicro)}`,
  );
  return { decision: 'ALLOW', reasons };
}

export function recordSpend(mandate, amountMicro) {
  if (amountMicro > remainingMicro(mandate)) {
    throw new Error('recordSpend would exceed the mandate budget cap');
  }
  mandate.spentMicro += amountMicro;
  return mandate.spentMicro;
}

export function mandateSummary(mandate) {
  return {
    id: mandate.id,
    owner: mandate.owner,
    budgetCap: fmtUsdc(mandate.budgetCapMicro),
    autoApproveLimit: fmtUsdc(mandate.autoApproveLimitMicro),
    spent: fmtUsdc(mandate.spentMicro),
    remaining: fmtUsdc(remainingMicro(mandate)),
    allowlist: mandate.allowlist,
    expiresAt: mandate.expiresAt,
  };
}
