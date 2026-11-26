/**
 * Regression tests for the remaining Codex "fix before judging" items
 * (2026-11-26): M5 split-failure state check + quarantine, C3 client
 * in-flight payment journal + recovery, C6 wallet file lock.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEncodedToken, type Proof } from '@cashu/cashu-ts';
import { CashuGate, sumProofs } from '../src/gate.js';
import type { ProofStore } from '../src/store.js';
import {
  acquireWalletLock,
  payForCall,
  recoverInflight,
  type PaymentWallet,
  type WalletFile,
} from '../src/client.js';

const MINT = 'https://mint.example';

let secretCounter = 1000;
function fakeProof(amount: number): Proof {
  secretCounter += 1;
  return {
    id: '009a1f293cbfe5e9',
    amount,
    secret: `secret-b-${secretCounter}`,
    C: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  } as Proof;
}

function tokenFor(amounts: number[]): string {
  return getEncodedToken({ mint: MINT, proofs: amounts.map((a) => fakeProof(a)), unit: 'sat' });
}

function memoryStore(): { store: ProofStore; entries: Array<Record<string, unknown>> } {
  const entries: Array<Record<string, unknown>> = [];
  return {
    entries,
    store: {
      append: (e: unknown) => {
        entries.push(e as Record<string, unknown>);
      },
      readAll: () => [...entries],
    },
  };
}

const throwingSplitter = async (): Promise<{ keep: Proof[]; send: Proof[] }> => {
  throw new Error('connection reset by mint');
};

test('M5: a split failure with provably unspent inputs still serves and keeps the full amount', async () => {
  const { store } = memoryStore();
  let paid = 0;
  const gate = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: store,
    redeemer: async () => [fakeProof(8)],
    splitter: throwingSplitter,
    splitStateCheck: async () => 'unspent',
    onPayment: () => {
      paid += 1;
    },
  });
  const orig = console.error;
  console.error = () => undefined;
  try {
    const res = await gate.verifyPayment(tokenFor([8]));
    assert.equal(res.ok, true);
    assert.equal(paid, 1);
    if (res.ok) assert.equal(sumProofs(res.paid.proofs), 8, 'the gate keeps the full received amount');
  } finally {
    console.error = orig;
  }
});

test('M5: a split failure with spent inputs quarantines the token and never auto-settles it', async () => {
  const { store, entries } = memoryStore();
  let paid = 0;
  const gate = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: store,
    redeemer: async () => [fakeProof(8)],
    splitter: throwingSplitter,
    splitStateCheck: async () => 'not_unspent',
    onPayment: () => {
      paid += 1;
    },
  });
  const token = tokenFor([8]);
  const res = await gate.verifyPayment(token);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.reason, 'redeem_failed');
    assert.match(res.detail ?? '', /held for reconciliation/);
  }
  assert.equal(paid, 0, 'the payer is not served against possibly-spent money');
  assert.ok(entries.some((e) => e.type === 'redeem_quarantined'), 'the quarantine is journaled');
  assert.equal(
    entries.some((e) => e.type === 'redeemed'),
    false,
    'no redeemed record is written for a quarantined token',
  );

  // A fresh gate over the same journal must refuse from the index alone,
  // without touching the mint again.
  let redeemCalls = 0;
  const gate2 = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: store,
    redeemer: async () => {
      redeemCalls += 1;
      return [fakeProof(8)];
    },
  });
  const res2 = await gate2.verifyPayment(token);
  assert.equal(res2.ok, false);
  if (!res2.ok) assert.match(res2.detail ?? '', /held for reconciliation/);
  assert.equal(redeemCalls, 0);
});

test('M5: an unanswerable state check also quarantines (unknown is not unspent)', async () => {
  const { store, entries } = memoryStore();
  const gate = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: store,
    redeemer: async () => [fakeProof(8)],
    splitter: throwingSplitter,
    splitStateCheck: async () => {
      throw new Error('mint unreachable');
    },
  });
  const res = await gate.verifyPayment(tokenFor([8]));
  assert.equal(res.ok, false);
  assert.ok(entries.some((e) => e.type === 'redeem_quarantined'));
});

test('C3: the in-flight journal exists during the call and is cleared after a served payment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paynut-inflight-'));
  try {
    const inflightFile = join(dir, 'wallet.json.inflight.json');
    let existedDuringCall = false;
    let journaledToken = '';
    const wallet: PaymentWallet = {
      send: async () => ({ keep: [], send: [fakeProof(5)] }),
      receive: async () => [fakeProof(1)],
    };
    const store: WalletFile = { mint: MINT, unit: 'sat', proofs: [fakeProof(5)] };
    const fetchImpl = async () => {
      existedDuringCall = existsSync(inflightFile);
      if (existedDuringCall) {
        journaledToken = (JSON.parse(readFileSync(inflightFile, 'utf8')) as { token: string }).token;
      }
      return {
        status: 200,
        headers: { get: () => null },
        text: async () => 'ok',
      } as unknown as Response;
    };
    const out = await payForCall(
      'https://api.example/call',
      5,
      wallet,
      store,
      () => undefined,
      fetchImpl,
      undefined,
      inflightFile,
    );
    assert.equal(out.status, 200);
    assert.equal(existedDuringCall, true, 'the journal was written before the request left');
    assert.ok(journaledToken.startsWith('cashu'), 'the journal carries the payment token');
    assert.equal(existsSync(inflightFile), false, 'a served payment clears its journal');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C3: recoverInflight swaps a leftover journal back into the wallet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paynut-inflight-'));
  try {
    const inflightFile = join(dir, 'wallet.json.inflight.json');
    writeFileSync(
      inflightFile,
      JSON.stringify({ token: tokenFor([7]), amount: 7, url: 'https://api.example/call' }),
    );
    const recovered = fakeProof(7);
    const wallet: PaymentWallet = {
      send: async () => ({ keep: [], send: [] }),
      receive: async () => [recovered],
    };
    const store: WalletFile = { mint: MINT, unit: 'sat', proofs: [] };
    let saved = false;
    await recoverInflight(wallet, store, () => {
      saved = true;
    }, inflightFile);
    assert.equal(sumProofs(store.proofs), 7);
    assert.equal(saved, true);
    assert.equal(existsSync(inflightFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C6: the wallet lock excludes a second holder, releases, and takes over a stale lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'paynut-lock-'));
  try {
    const lockFile = join(dir, 'wallet.json.lock');
    const release = acquireWalletLock(lockFile);
    assert.throws(() => acquireWalletLock(lockFile, 250), /held by another paynut process/);
    release();
    const release2 = acquireWalletLock(lockFile, 250);
    release2();
    // Stale takeover: a lock left by a dead process (mtime 200s ago).
    writeFileSync(lockFile, 'dead-holder');
    const past = new Date(Date.now() - 200_000);
    utimesSync(lockFile, past, past);
    const release3 = acquireWalletLock(lockFile, 250);
    release3();
    assert.equal(existsSync(lockFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
