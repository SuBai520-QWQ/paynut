/**
 * Regression tests for the Codex second-round review (2026-11-26):
 * store torn-tail scan + unterminated record, gate journal-read failure,
 * gate duplicate-during-split, gate log secret hygiene, client pending
 * quote integrity + named ISSUED error, client change save-failure path.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEncodedToken, type Proof, type Wallet } from '@cashu/cashu-ts';
import { CashuGate, sumProofs } from '../src/gate.js';
import { FileProofStore, type ProofStore } from '../src/store.js';
import {
  PendingQuoteError,
  QuoteAlreadyIssuedError,
  payForCall,
  topUp,
  type PaymentWallet,
  type WalletFile,
} from '../src/client.js';

const MINT = 'https://mint.example';

let secretCounter = 0;
function fakeProof(amount: number): Proof {
  secretCounter += 1;
  return {
    id: '009a1f293cbfe5e9',
    amount,
    secret: `secret-${secretCounter}`,
    C: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  } as Proof;
}

function tokenFor(amounts: number[], unit?: string): string {
  return getEncodedToken({ mint: MINT, proofs: amounts.map((a) => fakeProof(a)), unit });
}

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

/** Run fn with console.error captured into one string. */
async function capturingErrors<T>(fn: () => Promise<T>): Promise<{ out: T; logged: string }> {
  const orig = console.error;
  const chunks: string[] = [];
  console.error = (...args: unknown[]) => {
    chunks.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a))).join(' '));
  };
  try {
    return { out: await fn(), logged: chunks.join('\n') };
  } finally {
    console.error = orig;
  }
}

test('store: a torn record longer than 64 KiB does not truncate the whole journal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'paynut-journal-'));
  try {
    const file = join(dir, 'journal.jsonl');
    const good = JSON.stringify({ type: 'redeemed', tokenHash: 'aaa', proofs: [] });
    // A torn fragment far longer than the old 64 KiB scan window.
    writeFileSync(file, `${good}\n{"type":"redeemed","proofs":"${'x'.repeat(150_000)}`);
    const store = new FileProofStore(file);
    store.append({ type: 'redeem_started', tokenHash: 'bbb' });
    const all = store.readAll() as { tokenHash?: string }[];
    assert.equal(all.length, 2, 'the good record and the appended record survive');
    assert.equal(all[0].tokenHash, 'aaa');
    assert.equal(all[1].tokenHash, 'bbb');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store: a complete unterminated final record survives the first append', () => {
  const dir = mkdtempSync(join(tmpdir(), 'paynut-journal-'));
  try {
    const file = join(dir, 'journal.jsonl');
    const good = JSON.stringify({ type: 'redeem_started', tokenHash: 'aaa' });
    const unterminated = JSON.stringify({ type: 'redeemed', tokenHash: 'bbb', proofs: [] });
    writeFileSync(file, `${good}\n${unterminated}`);
    const store = new FileProofStore(file);
    store.append({ type: 'redeem_started', tokenHash: 'ccc' });
    const all = store.readAll() as { tokenHash?: string }[];
    assert.deepEqual(
      all.map((e) => e.tokenHash),
      ['aaa', 'bbb', 'ccc'],
      'readAll and the repair path agree: the unterminated record is kept',
    );
    assert.ok(readFileSync(file, 'utf8').endsWith('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gate: a journal read failure refuses redemption without calling the mint, then recovers', async () => {
  let readCalls = 0;
  let redeemCalls = 0;
  const entries: unknown[] = [];
  const store: ProofStore = {
    append: (e: unknown) => {
      entries.push(e);
    },
    readAll: () => {
      readCalls += 1;
      if (readCalls === 1) throw new Error('disk gone');
      return [...entries];
    },
  };
  const gate = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: store,
    redeemer: async () => {
      redeemCalls += 1;
      return [fakeProof(5)];
    },
  });
  const token = tokenFor([5], 'sat');
  const { out: first } = await capturingErrors(() => gate.verifyPayment(token));
  assert.equal(first.ok, false);
  if (!first.ok) assert.equal(first.reason, 'redeem_failed');
  assert.equal(redeemCalls, 0, 'the mint is never touched while the journal is unreadable');
  const second = await gate.verifyPayment(token);
  assert.equal(second.ok, true, 'the read is retried, not latched, so a later verify succeeds');
  assert.equal(redeemCalls, 1);
});

test('gate: a duplicate during the split gets a transient refusal and no premature redeemed record', async () => {
  const { store, entries } = memoryStore();
  let releaseSplit!: () => void;
  let splitEntered!: () => void;
  const splitGate = new Promise<void>((r) => {
    releaseSplit = r;
  });
  const entered = new Promise<void>((r) => {
    splitEntered = r;
  });
  const gate = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: store,
    redeemer: async () => [fakeProof(8)],
    splitter: async () => {
      splitEntered();
      await splitGate;
      return { keep: [fakeProof(5)], send: [fakeProof(3)] };
    },
  });
  const token = tokenFor([8], 'sat');
  const attemptA = gate.verifyPayment(token);
  await entered;
  const dup = await gate.verifyPayment(token);
  assert.equal(dup.ok, false);
  if (!dup.ok) {
    assert.equal(dup.reason, 'redeem_failed');
    assert.match(dup.detail ?? '', /in progress/);
  }
  assert.equal(
    entries.some((e) => (e as { type?: string }).type === 'redeemed'),
    false,
    'no redeemed record exists while the first attempt is still splitting',
  );
  releaseSplit();
  const a = await attemptA;
  assert.equal(a.ok, true);
  const redeemed = entries.filter((e) => (e as { type?: string }).type === 'redeemed');
  assert.equal(redeemed.length, 1, 'exactly one redeemed record, written by the attempt itself');
  const third = await gate.verifyPayment(token);
  assert.equal(third.ok, false);
  if (!third.ok) assert.equal(third.reason, 'already_redeemed');
});

test('gate: a failed journal append never prints proof secrets to the log', async () => {
  const secretProof = fakeProof(5);
  const store: ProofStore = {
    append: (e: unknown) => {
      if ((e as { type?: string }).type === 'redeemed') throw new Error('disk full');
    },
    readAll: () => [],
  };
  const gate = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: store,
    redeemer: async () => [secretProof],
  });
  const { out, logged } = await capturingErrors(() => gate.verifyPayment(tokenFor([5], 'sat')));
  assert.equal(out.ok, true, 'the settled payment still answers in-process');
  assert.ok(!logged.includes(secretProof.secret), 'the proof secret is not in the log');
});

test('gate: an un-encodable refund with a journal keeps secrets out of the log but journals the proofs', async () => {
  const { store, entries } = memoryStore();
  const secretProof = { ...fakeProof(4), C: 123 } as unknown as Proof;
  const gate = new CashuGate({
    price: 5,
    mints: [MINT],
    proofStore: store,
    redeemer: async () => [secretProof], // received 4 < price 5 after fees
  });
  const { out, logged } = await capturingErrors(() => gate.verifyPayment(tokenFor([5], 'sat')));
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.reason, 'insufficient_after_fees');
  assert.ok(!logged.includes(secretProof.secret), 'the proof secret is not in the log');
  const refunded = entries.find((e) => (e as { type?: string }).type === 'redeem_refunded') as {
    proofs: Proof[];
  };
  assert.ok(refunded, 'the refund is journaled');
  assert.equal(refunded.proofs[0].secret, secretProof.secret, 'the journal record carries the proofs for recovery');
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

test('client: a corrupt pending quote file aborts the top-up and is left untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paynut-quote-'));
  try {
    const quoteFile = join(dir, 'wallet.json.quote.json');
    writeFileSync(quoteFile, '{"quote": "q-old", CORRUPT');
    const calls: string[] = [];
    const wallet = fakeWallet(calls, {});
    const store: WalletFile = { mint: MINT, unit: 'sat', proofs: [] };
    await assert.rejects(
      topUp(wallet, store, 100, () => undefined, quoteFile),
      (err: unknown) => err instanceof PendingQuoteError,
    );
    assert.equal(readFileSync(quoteFile, 'utf8'), '{"quote": "q-old", CORRUPT', 'file unchanged');
    assert.equal(calls.length, 0, 'no mint interaction happened');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('client: an ISSUED quote raises the named QuoteAlreadyIssuedError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paynut-quote-'));
  try {
    const quoteFile = join(dir, 'wallet.json.quote.json');
    writeFileSync(quoteFile, JSON.stringify({ quote: 'q-issued', request: 'inv-issued', amount: 32 }));
    const calls: string[] = [];
    const wallet = fakeWallet(calls, { 'q-issued': 'ISSUED' });
    const store: WalletFile = { mint: MINT, unit: 'sat', proofs: [] };
    await assert.rejects(
      topUp(wallet, store, 32, () => undefined, quoteFile),
      (err: unknown) => err instanceof QuoteAlreadyIssuedError,
    );
    assert.equal(existsSync(quoteFile), true, 'quote file stays as the recovery record');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('client: change received but unsaveable prints the received proofs, not the spent header token', async () => {
  const changeProof = fakeProof(3);
  const changeHeader = 'cashu-change-header-token';
  const wallet: PaymentWallet = {
    send: async () => ({ keep: [], send: [fakeProof(5)] }),
    receive: async () => [changeProof],
  };
  const store: WalletFile = { mint: MINT, unit: 'sat', proofs: [fakeProof(5)] };
  let saves = 0;
  const save = () => {
    saves += 1;
    if (saves >= 2) throw new Error('disk full');
  };
  const fetchImpl = async () =>
    ({
      status: 200,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'x-cashu-change' ? changeHeader : null),
      },
      text: async () => 'ok',
    }) as unknown as Response;
  const { out, logged } = await capturingErrors(() =>
    payForCall('https://api.example/call', 5, wallet, store, save, fetchImpl),
  );
  assert.equal(out.status, 200);
  assert.equal(out.change, 3);
  assert.ok(logged.includes(changeProof.secret), 'the received proofs are the recovery record');
  assert.ok(!logged.includes(`keep it for recovery:\n${changeHeader}`), 'the spent header token is not offered as recovery');
  assert.equal(sumProofs(store.proofs), 3);
});
