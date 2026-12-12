# Mandate Desk — a stock-research agent that spends under your mandate

An agent that buys tokenized-stock research with x402 micropayments inside an owner-set mandate (budget cap, payee allowlist, expiry), escalates anything above the cap to a human approval queue, and hash-chains every decision into an auditable log.

Built for **Base Stocks Maxxing — Agentic Stock Finance**.

## What it does

1. The owner sets a research mandate: a USDC budget cap, an allowlist of research providers, and an expiry. The agent cannot spend outside it.
2. Inside the mandate, the agent purchases per-query stock research over x402 on Base and composes a cited brief on tokenized stocks (reference prices, market-hours status, what it could not verify).
3. Any purchase above the auto-approve limit returns `NEEDS_APPROVAL` instead of executing. Every decision — bought, refused, escalated — is appended to a hash-chained audit log the owner can verify.

**Why it fits Agentic Stock Finance:** it is an agent that researches tokenized stocks and pays for its own inputs, with the spending guardrails real owners need before they let an agent touch money. Research-only by design: it never trades, so it stays usable where trading is restricted.

## Run the demo

```bash
npm install
npm run demo   # full loop: ALLOW purchase, NEEDS_APPROVAL, owner approval, DENY, audit verify
npm test       # gate, audit chain, and end-to-end x402 tests
```

The demo uses ephemeral Base Sepolia keys and a local research provider. Signatures are real EIP-3009 `TransferWithAuthorization` authorizations for Base Sepolia USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`) and are verified by the provider (signature recovery, amount/payee binding, validity window, nonce replay protection). Settlement in the default demo mode is **local-simulated** — clearly labelled in every receipt — because it needs no faucet funds.

For real on-chain settlement on Base Sepolia:

```bash
# buyer funded with testnet USDC, facilitator funded with testnet ETH for gas
AGENT_PRIVATE_KEY=0x... FACILITATOR_PRIVATE_KEY=0x... SETTLE_MODE=onchain npm run demo
```

The facilitator then submits `transferWithAuthorization` to the USDC contract and the audit log records the transaction hash.

## How a purchase flows

```
owner mandate ──► agent ──GET /research/AAPL──► provider
                          ◄── 402 + PaymentRequirements (x402, exact, eip155:84532)
                 gate(mandate, price, payee)
                   ├─ ALLOW           sign EIP-3009, retry with X-PAYMENT, brief
                   ├─ NEEDS_APPROVAL  queue for owner, sign nothing
                   └─ DENY            refuse, sign nothing
                 every branch ──► hash-chained audit log
```

## Components

| File | Role |
| --- | --- |
| `src/mandate.js` | Mandate + gate engine: budget cap, auto-approve limit, allowlist, expiry |
| `src/audit.js` | SHA-256 hash-chained audit log + standalone verifier |
| `src/x402.js` | x402 exact-scheme layer for Base: requirements, EIP-3009 signing, facilitator verify/settle |
| `src/provider.js` | Research provider sold per query over x402 (basic $0.25 / premium $2.00), cited payloads, explicit `notVerified` list |
| `src/agent.js` | Buyer agent: gate-before-sign, approval queue, cited brief composer |
| `src/demo.js` | End-to-end demo; writes `evidence/demo-run.json` |

## Lineage

The mandate/gate/audit core is ported from RadarPay A2A (ERC-8004 + x402), previously verified end-to-end on Concordium testnet (1 CCD ALLOW / 3 CCD NEEDS_APPROVAL, registry badge gate). New for Base: the stock-research provider adapter (reference price + market-hours + unverified-items disclosure), Base Sepolia x402 settlement, and the brief generator. `agent-card.json` carries the ERC-8004-style agent registration card.

## Honesty notes

- Reference prices come from Yahoo Finance's chart API (Stooq fallback) and are labelled as underlying-equity prices, not token prices. If the source is unreachable, the brief says "could not verify" instead of guessing.
- On-chain token price/liquidity and issuer redemption terms are listed under `notVerified` — no venue is queried in this build.
- Local-simulated settlement receipts are never presented as on-chain transactions.
