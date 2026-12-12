// x402 payment layer for Base (scheme "exact", EIP-3009 authorization).
//
// Flow, per the x402 protocol:
//   1. Buyer requests a paid resource without payment.
//   2. Server replies HTTP 402 with PaymentRequirements (accepts[]).
//   3. Buyer signs an EIP-3009 TransferWithAuthorization for USDC and
//      retries with the X-PAYMENT header (base64 JSON PaymentPayload).
//   4. Server (via a facilitator) verifies the signature and settles:
//      on-chain by submitting transferWithAuthorization to the USDC
//      contract, which moves funds buyer -> payTo. The buyer needs no
//      ETH; the facilitator pays gas.
//
// Settlement modes:
//   - "onchain": real settlement on Base Sepolia. Requires a facilitator
//     key with testnet ETH (FACILITATOR_PRIVATE_KEY) and a buyer funded
//     with testnet USDC. Returns the transaction hash.
//   - "local": signature verification + replay protection only, producing
//     a clearly-labelled local receipt. Used for the offline demo so the
//     full protocol (402 -> mandate gate -> sign -> verify -> deliver)
//     runs end-to-end without faucet funds. Local receipts are NOT
//     on-chain settlements and are never presented as such.

import { randomBytes } from 'node:crypto';
import {
  createPublicClient,
  createWalletClient,
  http,
  recoverTypedDataAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

export const BASE_SEPOLIA = {
  chain: baseSepolia,
  chainId: 84532,
  caip2: 'eip155:84532',
  // Circle USDC on Base Sepolia (6 decimals, EIP-3009 capable).
  usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  // EIP-712 domain of the Base Sepolia USDC contract.
  eip712: { name: 'USDC', version: '2' },
  rpcUrl: process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org',
};

const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
};

export function paymentRequirements({ amountMicro, payTo, resourceUrl, description }) {
  return {
    x402Version: 2,
    error: 'X-PAYMENT header is required',
    resource: { url: resourceUrl, description, mimeType: 'application/json' },
    accepts: [
      {
        scheme: 'exact',
        network: BASE_SEPOLIA.caip2,
        amount: amountMicro.toString(),
        asset: BASE_SEPOLIA.usdc,
        payTo,
        maxTimeoutSeconds: 120,
        extra: { name: BASE_SEPOLIA.eip712.name, version: BASE_SEPOLIA.eip712.version },
      },
    ],
  };
}

/** Buyer side: sign an EIP-3009 authorization satisfying one accepts[] entry. */
export async function signPayment(account, requirement) {
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address,
    to: requirement.payTo,
    value: requirement.amount,
    validAfter: String(now - 60),
    validBefore: String(now + requirement.maxTimeoutSeconds),
    nonce: `0x${randomBytes(32).toString('hex')}`,
  };
  const signature = await account.signTypedData({
    domain: {
      name: requirement.extra.name,
      version: requirement.extra.version,
      chainId: BASE_SEPOLIA.chainId,
      verifyingContract: requirement.asset,
    },
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: authorization.from,
      to: authorization.to,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  });
  return {
    x402Version: 2,
    accepted: requirement,
    payload: { signature, authorization },
  };
}

export const encodePaymentHeader = (payload) =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');

export function decodePaymentHeader(header) {
  return JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
}

/**
 * Facilitator side: verify a PaymentPayload against the requirements the
 * server issued. Checks scheme/network/asset/payee/amount binding, the
 * validity window, the EIP-712 signature, and nonce replay.
 */
export async function verifyPayment(payload, requirement, seenNonces) {
  const fail = (reason) => ({ ok: false, reason });
  if (!payload || payload.x402Version !== 2) return fail('unsupported x402 version');
  const auth = payload.payload?.authorization;
  const signature = payload.payload?.signature;
  if (!auth || !signature) return fail('missing authorization or signature');
  if (auth.to.toLowerCase() !== requirement.payTo.toLowerCase()) return fail('payee mismatch');
  if (BigInt(auth.value) !== BigInt(requirement.amount)) return fail('amount mismatch');
  const now = Math.floor(Date.now() / 1000);
  if (now <= Number(auth.validAfter)) return fail('authorization not yet valid');
  if (now >= Number(auth.validBefore)) return fail('authorization expired');
  if (seenNonces.has(auth.nonce)) return fail('nonce already used (replay)');
  let signer;
  try {
    signer = await recoverTypedDataAddress({
      domain: {
        name: requirement.extra.name,
        version: requirement.extra.version,
        chainId: BASE_SEPOLIA.chainId,
        verifyingContract: requirement.asset,
      },
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message: {
        from: auth.from,
        to: auth.to,
        value: BigInt(auth.value),
        validAfter: BigInt(auth.validAfter),
        validBefore: BigInt(auth.validBefore),
        nonce: auth.nonce,
      },
      signature,
    });
  } catch {
    return fail('signature recovery failed');
  }
  if (signer.toLowerCase() !== auth.from.toLowerCase()) return fail('signer is not the payer');
  return { ok: true, payer: auth.from, nonce: auth.nonce };
}

const USDC_ABI = [
  {
    name: 'transferWithAuthorization',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'from', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' },
      { name: 'validBefore', type: 'uint256' },
      { name: 'nonce', type: 'bytes32' },
      { name: 'signature', type: 'bytes' },
    ],
    outputs: [],
  },
];

/**
 * Settle a verified payment. In "onchain" mode the facilitator submits
 * transferWithAuthorization on Base Sepolia and returns the tx hash.
 * In "local" mode it records a labelled local receipt (demo/offline).
 */
export async function settlePayment(payload, requirement, { mode = 'local' } = {}) {
  const auth = payload.payload.authorization;
  if (mode === 'onchain') {
    const key = process.env.FACILITATOR_PRIVATE_KEY;
    if (!key) throw new Error('onchain settlement requires FACILITATOR_PRIVATE_KEY (testnet ETH for gas)');
    const facilitator = privateKeyToAccount(key);
    const wallet = createWalletClient({
      account: facilitator,
      chain: BASE_SEPOLIA.chain,
      transport: http(BASE_SEPOLIA.rpcUrl),
    });
    const publicClient = createPublicClient({
      chain: BASE_SEPOLIA.chain,
      transport: http(BASE_SEPOLIA.rpcUrl),
    });
    const txHash = await wallet.writeContract({
      address: requirement.asset,
      abi: USDC_ABI,
      functionName: 'transferWithAuthorization',
      args: [
        auth.from,
        auth.to,
        BigInt(auth.value),
        BigInt(auth.validAfter),
        BigInt(auth.validBefore),
        auth.nonce,
        payload.payload.signature,
      ],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') throw new Error(`settlement tx reverted: ${txHash}`);
    return { mode: 'onchain', network: BASE_SEPOLIA.caip2, txHash, payer: auth.from };
  }
  return {
    mode: 'local-simulated',
    network: BASE_SEPOLIA.caip2,
    note: 'signature verified locally; no on-chain settlement in demo mode',
    payer: auth.from,
    nonce: auth.nonce,
  };
}
