import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createMandate, evaluate, recordSpend, usdc } from '../src/mandate.js';
import { AuditLog, verifyAuditChain } from '../src/audit.js';
import { startProvider } from '../src/provider.js';
import { MandateDeskAgent } from '../src/agent.js';

const providerAccount = privateKeyToAccount(generatePrivateKey());
const rogueAccount = privateKeyToAccount(generatePrivateKey());

function freshMandate(overrides = {}) {
  return createMandate({
    owner: 'owner@example.com',
    budgetCapMicro: usdc(5),
    autoApproveLimitMicro: usdc(0.5),
    allowlist: [{ name: 'Research', payTo: providerAccount.address }],
    expiresAt: new Date(Date.now() + 3600_000),
    ...overrides,
  });
}

test('gate: inside mandate is ALLOW', () => {
  const { decision } = evaluate(freshMandate(), {
    payTo: providerAccount.address,
    amountMicro: usdc(0.25),
  });
  assert.equal(decision, 'ALLOW');
});

test('gate: above auto-approve limit is NEEDS_APPROVAL', () => {
  const { decision } = evaluate(freshMandate(), {
    payTo: providerAccount.address,
    amountMicro: usdc(2),
  });
  assert.equal(decision, 'NEEDS_APPROVAL');
});

test('gate: non-allowlisted payee is DENY', () => {
  const { decision } = evaluate(freshMandate(), {
    payTo: rogueAccount.address,
    amountMicro: usdc(0.25),
  });
  assert.equal(decision, 'DENY');
});

test('gate: expired mandate is DENY', () => {
  const mandate = freshMandate({ expiresAt: new Date(Date.now() - 1000) });
  const { decision } = evaluate(mandate, {
    payTo: providerAccount.address,
    amountMicro: usdc(0.25),
  });
  assert.equal(decision, 'DENY');
});

test('gate: budget exhaustion is DENY even below auto-approve limit', () => {
  const mandate = freshMandate();
  recordSpend(mandate, usdc(4.9));
  const { decision } = evaluate(mandate, {
    payTo: providerAccount.address,
    amountMicro: usdc(0.25),
  });
  assert.equal(decision, 'DENY');
});

test('audit chain verifies and detects tampering', () => {
  const log = new AuditLog();
  log.append('m1', 'gate', { decision: 'ALLOW' });
  log.append('m1', 'settled', { amount: '$0.25' });
  assert.equal(verifyAuditChain(log.entries).ok, true);
  const tampered = structuredClone(log.entries);
  tampered[0].detail = tampered[0].detail.replace('ALLOW', 'DENY');
  const check = verifyAuditChain(tampered);
  assert.equal(check.ok, false);
  assert.equal(check.failedSeq, 1);
});

test('e2e: ALLOW purchase, NEEDS_APPROVAL queue, owner approval, DENY', async () => {
  const provider = await startProvider({ payTo: providerAccount.address });
  const rogue = await startProvider({ payTo: rogueAccount.address });
  try {
    const agent = new MandateDeskAgent({
      account: privateKeyToAccount(generatePrivateKey()),
      mandate: freshMandate(),
    });

    const basic = await agent.buyResearch(`${provider.url}/research/AAPL?tier=basic`);
    assert.equal(basic.status, 'purchased');
    assert.equal(basic.research.symbol, 'AAPL');
    assert.equal(agent.mandate.spentMicro, usdc(0.25));

    const premium = await agent.buyResearch(`${provider.url}/research/AAPL?tier=premium`);
    assert.equal(premium.status, 'needs-approval');
    assert.equal(agent.mandate.spentMicro, usdc(0.25), 'nothing spent before approval');

    const approved = await agent.approve(premium.approvalId);
    assert.equal(approved.status, 'purchased');
    assert.equal(agent.mandate.spentMicro, usdc(2.25));

    const denied = await agent.buyResearch(`${rogue.url}/research/AAPL?tier=basic`);
    assert.equal(denied.status, 'denied');
    assert.equal(agent.mandate.spentMicro, usdc(2.25));

    assert.equal(agent.verifyAudit().ok, true);
    assert.match(agent.composeBrief(), /hash chain VERIFIED/);
  } finally {
    provider.server.close();
    rogue.server.close();
  }
});

test('provider: unpaid request gets 402 with Base Sepolia requirements', async () => {
  const provider = await startProvider({ payTo: providerAccount.address });
  try {
    const res = await fetch(`${provider.url}/research/MSFT?tier=basic`);
    assert.equal(res.status, 402);
    const body = await res.json();
    assert.equal(body.accepts[0].network, 'eip155:84532');
    assert.equal(body.accepts[0].scheme, 'exact');
    assert.equal(body.accepts[0].amount, usdc(0.25).toString());
  } finally {
    provider.server.close();
  }
});
