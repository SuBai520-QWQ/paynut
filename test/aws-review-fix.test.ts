/**
 * Regression tests for the AWS Quick review fix batch (2026-11-26):
 * gate H2/H3/M1/L2, store S1, client C1/C2.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEncodedToken, type Proof, type Wallet } from '@cashu/cashu-ts';
import { CashuGate, PreSubmissionError, sumProofs } from '../src/gate.js';
import { FileProofStore, type ProofStore } from '../src/store.js';
import { topUp, type WalletFile } from '../src/client.js';

const MINT = 'https://mint.example';

let secretCounter = 0;
function fakeProof(amount: number, badC = false): Proof {
  secretCounter += 1;
  return {
    id: '009a1f293cbfe5e9',
    amount,
    secret: `secret-${secretCounter}`,
    C: badC
      ? 'not-a-hex-string'
      : '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  } as Proof;
}

function tokenFor(amounts: number[], unit?: string): string {
  return getEncodedToken({ mint: MINT, proofs: amounts.map((a) => fakeProof(a)), unit });
}

function hashOf(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** In-memory ProofStore that keeps every appended entry. */
function memoryStore(preload: unknown[] = []): { store: ProofStore; entries: unknown[] } {
  const entries: unknown[] = [...preload];
  return {
    entries,
    store: {
      append: (e: unknown) => {
        entries.push(e);
      },
      readAll: () => [...entries],
    },
  };
}

test('H3: change-encoding failure keeps the post-split proofs, not the spent inputs', async () => {
  const { store, entries } = memoryStore();
  const gate = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: store,
    redeemer: async () => [fakeProof(8)],
    splitter: async () => ({
      keep: [fakeProof(5)],
      // A send proof getEncodedToken refuses to serialize (bad C).
      send: [fakeProof(3, true)],
    }),
  });
  const res = await gate.verifyPayment(tokenFor([8], 'sat'));
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.changeToken, undefined);
    // Both post-split halves are kept and reported honestly.
    assert.equal(res.paid.amount, 8);
    assert.equal(sumProofs(res.paid.proofs), 8);
    assert.equal(res.paid.proofs.length, 2);
  }
  const redeemed = entries.find(
    (e) => (e as { type?: string }).type === 'redeemed',
  ) as { proofs: Proof[] };
  assert.ok(redeemed, 'redemption is journaled');
  assert.equal(sumProofs(redeemed.proofs), 8);
});

test('H2/M2: replay quarantines an orphaned received record without settling or contacting the mint', async (t) => {
  const token = tokenFor([8], 'sat');
  const receivedProofs = [fakeProof(8)];
  const { store, entries } = memoryStore([
    { type: 'redeem_started', at: '2026-11-26T00:00:00.000Z', tokenHash: hashOf(token) },
    {
      type: 'received',
      at: '2026-11-26T00:00:01.000Z',
      mint: MINT,
      tokenHash: hashOf(token),
      proofs: receivedProofs,
    },
  ]);
  const mintCall = t.mock.fn(async () => { throw new Error('unexpected mint call'); });
  const onPayment = t.mock.fn();
  const gate = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: store,
    redeemer: mintCall,
    splitter: mintCall,
    splitStateCheck: mintCall,
    onPayment,
  });
  const res = await gate.verifyPayment(token);
  assert.deepEqual(res, {
    ok: false,
    reason: 'redeem_failed',
    detail: 'recovery state unresolved — held for reconciliation',
  });
  assert.equal(mintCall.mock.callCount(), 0);
  assert.equal(onPayment.mock.callCount(), 0);
  assert.deepEqual(
    entries.map((entry) => (entry as { type: string }).type),
    ['redeem_started', 'received', 'redeem_quarantined'],
  );
});

test('M1: a concurrent retry refusal is not cached; after a pre-submission abort the token redeems', async () => {
  let behavior: 'hang' | 'ok' = 'hang';
  let release!: (err: Error) => void;
  const gate = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: memoryStore().store,
    redeemer: async () => {
      if (behavior === 'hang') {
        await new Promise<never>((_resolve, reject) => {
          release = reject;
        });
      }
      return [fakeProof(5)];
    },
  });
  const token = tokenFor([5], 'sat');

  const first = gate.verifyPayment(token);
  const second = await gate.verifyPayment(token);
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.reason, 'redeem_failed');

  release(new PreSubmissionError('mint could not be loaded'));
  const firstResult = await first;
  assert.equal(firstResult.ok, false);

  behavior = 'ok';
  const third = await gate.verifyPayment(token);
  assert.equal(third.ok, true, 'the never-submitted token must redeem on retry');
});

test('L2: a unit-less (v3) token is sat — rejected by a usd gate, accepted by a sat gate', async () => {
  const unitless = tokenFor([5]);
  let redeemed = 0;
  const usdGate = new CashuGate({
    price: 5,
    unit: 'usd',
    mints: [MINT],
    redeemer: async () => {
      redeemed += 1;
      return [fakeProof(5)];
    },
  });
  const rejected = await usdGate.verifyPayment(unitless);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.equal(rejected.reason, 'wrong_unit');
  assert.equal(redeemed, 0);

  const satGate = new CashuGate({
    price: 5,
    mints: [MINT],
    redeemer: async () => [fakeProof(5)],
    splitter: async (_m, _a, proofs) => ({ keep: proofs, send: [] }),
  });
  const accepted = await satGate.verifyPayment(unitless);
  assert.equal(accepted.ok, true);
});

test('S1: a torn final journal line is repaired on first append, not glued to the next record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'paynut-journal-'));
  try {
    const file = join(dir, 'journal.jsonl');
    const good = JSON.stringify({ type: 'redeem_started', tokenHash: 'aaa' });
    writeFileSync(file, `${good}\n{"type":"redeemed","mint":"https://mi`);
    const store = new FileProofStore(file);
    store.append({ type: 'redeem_started', tokenHash: 'bbb' });
    const all = store.readAll();
    assert.equal(all.length, 2, 'both complete records survive');
    assert.ok(readFileSync(file, 'utf8').endsWith('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeWallet(calls: string[], quoteStates: Record<string, string>) {
  return {
    createMintQuoteBolt11: async (amount: number) => {
      calls.push(`create:${amount}`);
      return { quote: `q-${amount}`, request: `inv-${amount}` };
    },
    checkMintQuoteBolt11: async (quote: string) => {
      calls.push(`check:${quote}`);
      return { state: quoteStates[quote] ?? 'PAID' };
    },
    mintProofs: async (amount: number, quote: string) => {
      calls.push(`mint:${amount}:${quote}`);
      return [fakeProof(amount)];
    },
  } as unknown as Wallet;
}

test('C2: a pending quote for another amount is settled, never overwritten', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paynut-quote-'));
  try {
    const quoteFile = join(dir, 'wallet.json.quote.json');
    writeFileSync(
      quoteFile,
      JSON.stringify({ quote: 'q-old', request: 'inv-old', amount: 32 }),
    );
    const calls: string[] = [];
    const wallet = fakeWallet(calls, { 'q-old': 'PAID', 'q-100': 'PAID' });
    const store: WalletFile = { mint: MINT, unit: 'sat', proofs: [] };
    await topUp(wallet, store, 100, () => undefined, quoteFile);
    assert.deepEqual(
      calls.filter((c) => c.startsWith('mint:')),
      ['mint:32:q-old', 'mint:100:q-100'],
      'the old quote is minted first, then the new one',
    );
    assert.equal(sumProofs(store.proofs), 132);
    assert.equal(existsSync(quoteFile), false, 'quote file cleared at the end');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C1: an ISSUED quote fails fast with its own error and keeps the quote file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paynut-quote-'));
  try {
    const quoteFile = join(dir, 'wallet.json.quote.json');
    writeFileSync(
      quoteFile,
      JSON.stringify({ quote: 'q-issued', request: 'inv-issued', amount: 32 }),
    );
    const calls: string[] = [];
    const wallet = fakeWallet(calls, { 'q-issued': 'ISSUED' });
    const store: WalletFile = { mint: MINT, unit: 'sat', proofs: [] };
    await assert.rejects(
      topUp(wallet, store, 32, () => undefined, quoteFile),
      /already ISSUED/,
    );
    assert.equal(
      calls.some((c) => c.startsWith('mint:')),
      false,
      'no second mint attempt against an issued quote',
    );
    assert.equal(existsSync(quoteFile), true, 'quote file stays as the recovery record');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
