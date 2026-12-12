// Mandate Desk end-to-end demo.
//
// Runs the full loop locally with ephemeral testnet keys:
//   mandate -> x402 purchase inside the mandate (ALLOW)
//           -> premium purchase above the auto-approve limit (NEEDS_APPROVAL)
//           -> owner approval -> purchase executes
//           -> non-allowlisted provider (DENY)
//           -> hash-chained audit verification (+ tamper check)
//
// Settlement mode is "local" by default: signatures are real EIP-3009
// authorizations for Base Sepolia USDC and are verified by the provider,
// but no on-chain transfer happens without faucet funds. Set
// SETTLE_MODE=onchain with a funded buyer (testnet USDC) and
// FACILITATOR_PRIVATE_KEY (testnet ETH) for real Base Sepolia settlement.

import { mkdir, writeFile } from 'node:fs/promises';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createMandate, usdc, mandateSummary } from './mandate.js';
import { startProvider } from './provider.js';
import { MandateDeskAgent } from './agent.js';
import { verifyAuditChain } from './audit.js';

const settleMode = process.env.SETTLE_MODE || 'local';
const say = (s = '') => console.log(s);

const providerAccount = privateKeyToAccount(generatePrivateKey());
const rogueAccount = privateKeyToAccount(generatePrivateKey());
const agentAccount = privateKeyToAccount(
  process.env.AGENT_PRIVATE_KEY || generatePrivateKey(),
);

const provider = await startProvider({ payTo: providerAccount.address, settleMode });
const rogue = await startProvider({ payTo: rogueAccount.address, settleMode });

say('=== Mandate Desk ===');
say('Agents can research stocks. The problem is letting them spend.');
say('');
say(`Agent wallet (Base Sepolia): ${agentAccount.address}`);
say(`Research provider:           ${provider.url} (payTo ${providerAccount.address})`);
say(`Settlement mode:             ${settleMode}`);
say('');

const mandate = createMandate({
  owner: 'owner@example.com',
  budgetCapMicro: usdc(5),
  autoApproveLimitMicro: usdc(0.5),
  allowlist: [{ name: 'Mandate Desk Research', payTo: providerAccount.address }],
  expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
});
const agent = new MandateDeskAgent({ account: agentAccount, mandate });

say('--- Owner mandate ---');
say(JSON.stringify(mandateSummary(mandate), null, 2));
say('');

say('--- 1. Basic AAPL research ($0.25, inside the mandate) ---');
const basic = await agent.buyResearch(`${provider.url}/research/AAPL?tier=basic`);
say(`decision: ALLOW -> ${basic.status}, paid $0.25 via x402 (${basic.settlement.mode})`);
if (basic.research.referencePrice) {
  say(`reference price: $${basic.research.referencePrice.close} as of ${basic.research.referencePrice.date}`);
  say(`source: ${basic.research.referencePrice.source}`);
} else {
  say('reference price: could not verify (quote source unreachable)');
}
say(`market: NYSE ${basic.research.market.status}`);
say('');

say('--- 2. Premium AAPL research ($2.00, above the $0.50 auto-approve limit) ---');
const premium = await agent.buyResearch(`${provider.url}/research/AAPL?tier=premium`);
say(`decision: ${premium.decision} -> nothing signed, queued as ${premium.approvalId}`);
say(`reason: ${premium.reasons.join('; ')}`);
say('');
say('--- Owner approves the queued purchase ---');
const approved = await agent.approve(premium.approvalId);
say(`approved -> ${approved.status}, paid $2.00 via x402 (${approved.settlement.mode})`);
say('');

say('--- 3. Same research from a provider NOT on the allowlist ---');
const denied = await agent.buyResearch(`${rogue.url}/research/AAPL?tier=basic`);
say(`decision: ${denied.decision} -> ${denied.status}`);
say(`reason: ${denied.reasons.join('; ')}`);
say('');

say('--- Brief composed from purchased research ---');
say(agent.composeBrief());
say('');

say('--- Audit log verification ---');
const check = agent.verifyAudit();
say(`entries: ${check.checked}, hash chain: ${check.ok ? 'VERIFIED' : 'BROKEN'}`);
const tampered = structuredClone(agent.audit.entries);
tampered[1].detail = tampered[1].detail.replace('ALLOW', 'DENY');
const tamperCheck = verifyAuditChain(tampered);
say(`tamper test (edit entry #2): ${tamperCheck.ok ? 'NOT DETECTED (bug)' : `detected at seq ${tamperCheck.failedSeq}`}`);
say('');
say('Every decision, verifiable.');

await mkdir(new URL('../evidence/', import.meta.url), { recursive: true });
await writeFile(
  new URL('../evidence/demo-run.json', import.meta.url),
  JSON.stringify(
    {
      ranAt: new Date().toISOString(),
      settleMode,
      agent: agentAccount.address,
      mandate: mandateSummary(mandate),
      purchases: agent.purchases.map((p) => ({
        url: p.url,
        amountMicro: p.amountMicro.toString(),
        settlement: p.settlement,
        symbol: p.research.symbol,
        tier: p.research.tier,
      })),
      approvalQueue: agent.approvalQueue.map((q) => ({
        id: q.id,
        url: q.url,
        amountMicro: q.amountMicro.toString(),
        state: q.state,
      })),
      audit: agent.audit.export(),
      auditVerification: check,
    },
    null,
    2,
  ),
);
say('');
say('Evidence written to evidence/demo-run.json');

provider.server.close();
rogue.server.close();
