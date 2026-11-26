/**
 * paynut demo client: a tiny file-backed Cashu wallet that pays for one call.
 *
 *   npx tsx src/client.ts [url] [--topup 32]
 *
 * Wallet state lives in ./client-wallet.json (proofs are bearer money — even
 * test sats — so the file is gitignored). If the balance cannot cover the
 * price, the client requests a mint quote, waits for it to be paid (the
 * public test mint uses a FakeWallet, so quotes settle on their own; with a
 * real mint you would pay the printed Lightning invoice), mints fresh proofs,
 * then pays and stores the change.
 */
import {
  closeSync,
  existsSync,
  fdatasyncSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Wallet, getEncodedToken } from '@cashu/cashu-ts';
import type { Proof } from '@cashu/cashu-ts';
import { sumProofs, normalizeMintUrl } from './gate.js';
import { TEST_MINT } from './server.js';

export interface WalletFile {
  mint: string;
  unit: string;
  proofs: Proof[];
}

const STORE = process.env.PAYNUT_WALLET ?? 'client-wallet.json';
const QUOTE_FILE = `${STORE}.quote.json`;
const INFLIGHT_FILE = `${STORE}.inflight.json`;
const LOCK_FILE = `${STORE}.lock`;
const MINT = normalizeMintUrl(process.env.PAYNUT_MINT ?? TEST_MINT);
const UNIT = 'sat';
export const DEFAULT_URL = 'http://localhost:8402/paid/fortune';

/**
 * The gate's error code for a token it refused to parse (src/gate.ts,
 * `reason: 'malformed_token'`; src/express.ts serves it as HTTP 400). It is
 * the ONLY rejection that proves the presented proofs were never redeemed —
 * every other failure leaves their fate unknown (H3).
 */
const MALFORMED_TOKEN_ERROR = 'malformed_token';

export interface CliOptions {
  url: string;
  topupAmount: number;
}

/** Parse `[url] [--topup N]`; the value after --topup is not the URL. */
export function parseArgs(args: string[]): CliOptions {
  let url: string | undefined;
  let topupAmount = 32;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--topup') {
      topupAmount = Number(args[i + 1]);
      i += 1;
      continue;
    }
    if (!args[i].startsWith('--') && url === undefined) url = args[i];
  }
  if (!Number.isInteger(topupAmount) || topupAmount <= 0) {
    throw new Error('--topup needs a positive integer');
  }
  return { url: url ?? DEFAULT_URL, topupAmount };
}

function backupPath(file: string, mint: string): string {
  return `${file}.${mint.replace(/[^a-zA-Z0-9]+/g, '_')}.bak`;
}

/**
 * First free backup path for a mint. Backups are bearer money: a later
 * backup must NEVER overwrite an earlier one (PN-N1 — the deterministic
 * path used to let the second switch destroy the first switch's wallet).
 */
function uniqueBackupPath(file: string, mint: string): string {
  const base = backupPath(file, mint);
  if (!existsSync(base)) return base;
  for (let n = 1; ; n += 1) {
    const candidate = `${base}.${n}`;
    if (!existsSync(candidate)) return candidate;
  }
}

/**
 * All parseable backups of `file` that belong to `mint`, NEWEST first (H6).
 *
 * Ordering by balance was the bug: the richest backup is usually the oldest
 * one, and restoring it resurrects proofs that were already spent — the next
 * payment then fails on spent inputs and the wallet looks bricked. mtime is
 * the only ordering that tracks "which of these did I write last".
 */
function candidateBackups(file: string, mint: string): { path: string; data: WalletFile }[] {
  const dir = dirname(file) || '.';
  const prefix = `${basename(file)}.`;
  const found: { path: string; data: WalletFile; mtimeMs: number }[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.includes('.bak')) continue;
    const path = join(dir, name);
    try {
      const data = JSON.parse(readFileSync(path, 'utf8')) as WalletFile;
      if (typeof data?.mint !== 'string' || !Array.isArray(data.proofs)) continue;
      if (normalizeMintUrl(data.mint) !== normalizeMintUrl(mint)) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      found.push({ path, data, mtimeMs });
    } catch {
      // Not a readable wallet backup; leave it alone.
    }
  }
  return found
    .sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      // Same millisecond: the higher `.bak.N` suffix was written later.
      return a.path < b.path ? 1 : a.path > b.path ? -1 : 0;
    })
    .map(({ path, data }) => ({ path, data }));
}

function emptyStore(mint: string): WalletFile {
  return { mint: normalizeMintUrl(mint), unit: UNIT, proofs: [] };
}

function adoptBackup(file: string, candidate: { path: string; data: WalletFile }): WalletFile {
  renameSync(candidate.path, file);
  console.error(`restored the wallet for ${candidate.data.mint} from backup ${candidate.path}`);
  return candidate.data;
}

/**
 * Read and validate the live wallet file. A file belonging to another mint is
 * moved aside rather than reused: the next save would otherwise overwrite
 * (and destroy) proofs that only that other mint can redeem. Returns
 * undefined when there is no usable live file for `mint`.
 */
function readLiveStore(file: string, mint: string): WalletFile | undefined {
  if (!existsSync(file)) return undefined;
  let data: WalletFile;
  try {
    data = JSON.parse(readFileSync(file, 'utf8')) as WalletFile;
  } catch (err) {
    throw new Error(
      `wallet file ${file} is not valid JSON (${err instanceof Error ? err.message : String(err)}); move it aside to start fresh`,
    );
  }
  if (typeof data?.mint !== 'string' || !Array.isArray(data.proofs)) {
    throw new Error(`wallet file ${file} is not a paynut wallet; move it aside to start fresh`);
  }
  // PN-N4: reject files whose unit or proof shapes do not match what this
  // client writes, instead of failing obscurely on the payment path.
  if (typeof data.unit === 'string' && data.unit !== UNIT) {
    throw new Error(
      `wallet file ${file} is for unit ${data.unit}, not ${UNIT}; move it aside to start fresh`,
    );
  }
  if (
    data.proofs.some(
      (p) => !p || typeof p !== 'object' || !Number.isFinite(Number((p as Proof).amount)),
    )
  ) {
    throw new Error(`wallet file ${file} holds malformed proofs; move it aside to start fresh`);
  }
  if (normalizeMintUrl(data.mint) === normalizeMintUrl(mint)) return data;
  const backup = uniqueBackupPath(file, data.mint);
  renameSync(file, backup);
  console.error(`wallet file is for mint ${data.mint}, not ${mint}; moved to ${backup}`);
  return undefined;
}

/**
 * Load the wallet file. A file belonging to another mint is moved aside
 * rather than reused; if a backup for the requested mint is lying around the
 * NEWEST one is restored as the live wallet (PN-N1, H6) instead of starting
 * from zero.
 */
export function loadStore(file: string, mint: string): WalletFile {
  const live = readLiveStore(file, mint);
  if (live) return live;
  const [restore] = candidateBackups(file, mint);
  if (restore) return adoptBackup(file, restore);
  return emptyStore(mint);
}

/** Does this set of proofs still spend? `true` = unspent. */
export type UnspentCheck = (proofs: Proof[]) => Promise<boolean>;

/**
 * Same as loadStore, but asks the mint before adopting a backup (H6): the
 * newest backup whose proofs still check as unspent wins. A backup the mint
 * reports as spent is skipped, because restoring it puts dead proofs in the
 * wallet and the next payment fails on them.
 *
 * When the mint cannot answer (offline, no checkstate method) the newest
 * backup is used as-is: refusing to start is worse than a stale wallet.
 */
export async function loadStoreChecked(
  file: string,
  mint: string,
  checkUnspent?: UnspentCheck,
): Promise<WalletFile> {
  const live = readLiveStore(file, mint);
  if (live) return live;

  const candidates = candidateBackups(file, mint);
  if (candidates.length === 0) return emptyStore(mint);
  if (!checkUnspent) return adoptBackup(file, candidates[0]);

  for (const candidate of candidates) {
    let unspent: boolean;
    try {
      unspent = await checkUnspent(candidate.data.proofs);
    } catch (err) {
      console.error(
        `could not check backup ${candidate.path} against the mint; using it as-is`,
        err,
      );
      return adoptBackup(file, candidate);
    }
    if (unspent) return adoptBackup(file, candidate);
    console.error(`backup ${candidate.path} holds only spent proofs; trying the next one`);
  }

  console.error(`every backup for ${mint} holds spent proofs; starting from an empty wallet`);
  return emptyStore(mint);
}

export function saveStore(file: string, store: WalletFile) {
  // Write-then-rename: a crash mid-write must not leave a truncated wallet
  // behind (round-1 known limit). renameSync is atomic on the same volume.
  // The temp file is fsynced before the rename (C7): without it a power
  // loss can land the rename on disk while the contents never arrive,
  // leaving an empty wallet file behind.
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    // writeSync may write fewer bytes than asked (Codex round-2): loop
    // until the whole wallet JSON is out before flushing and renaming —
    // a short write renamed over a good wallet would brick it.
    const buf = Buffer.from(JSON.stringify(store, null, 2), 'utf8');
    let written = 0;
    while (written < buf.length) {
      written += writeSync(fd, buf, written, buf.length - written);
    }
    fdatasyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  // C7 completion: fsync the directory so the rename itself is durable,
  // not just the temp file's contents.
  try {
    const dirFd = openSync(dirname(file) || '.', 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Some filesystems refuse directory fsync; the data fsyncs still hold.
  }
}

/**
 * Exclusive lock for the wallet file (C6): two CLI processes running at
 * once would load the same proofs and overwrite each other's saves,
 * silently discarding one run's balance changes. The lock is a
 * create-exclusive file holding a random token; a lock older than 120s is
 * treated as stale (a crashed holder must not brick the wallet forever)
 * and acquisition gives up after `timeoutMs`. Returns the release
 * function; releasing only removes the file if it still holds our token.
 */
export function acquireWalletLock(lockFile: string, timeoutMs = 15_000): () => void {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600);
      try {
        writeSync(fd, token);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockFile).mtimeMs > 120_000) {
          rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        // The lock raced away; just retry.
      }
      if (Date.now() > deadline) {
        throw new Error(
          `wallet lock ${lockFile} is held by another paynut process; try again shortly`,
        );
      }
      // Brief sync sleep: this CLI is single-purpose, blocking is fine.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (readFileSync(lockFile, 'utf8') === token) rmSync(lockFile, { force: true });
    } catch {
      // Already gone.
    }
  };
}

/**
 * Recover a payment journaled by a previous run that died mid-call (C3):
 * swap the recorded token back at the mint and bank the proofs. When the
 * swap fails the record is KEPT (the mint may just be unreachable) and the
 * token is printed as the last-resort recovery record.
 */
export async function recoverInflight(
  wallet: PaymentWallet,
  store: WalletFile,
  save: (s: WalletFile) => void,
  inflightFile: string,
): Promise<void> {
  if (!existsSync(inflightFile)) return;
  let token: string | undefined;
  try {
    const data = JSON.parse(readFileSync(inflightFile, 'utf8')) as { token?: unknown };
    if (typeof data?.token === 'string') token = data.token;
  } catch {
    // Corrupt record: handled below as unrecoverable.
  }
  if (!token) {
    console.error(
      `in-flight payment record ${inflightFile} is unreadable; deleting it — if a payment was in flight, its proofs are lost`,
    );
    rmSync(inflightFile, { force: true });
    return;
  }
  const back = await wallet.receive(token).catch(() => undefined);
  if (back) {
    store.proofs.push(...back);
    save(store);
    rmSync(inflightFile, { force: true });
    console.log(`recovered an interrupted payment worth ${sumProofs(back)} ${UNIT}`);
  } else {
    console.error(
      `an interrupted payment could not be swapped back yet; its record stays in ${inflightFile} for the next run. Token for manual recovery:\n${token}`,
    );
  }
}

interface PendingQuote {
  quote: string;
  request: string;
  amount: number;
}

function readPendingQuote(quoteFile: string, amount: number): PendingQuote | undefined {
  const data = readAnyPendingQuote(quoteFile);
  return data && data.amount === amount ? data : undefined;
}

/** The pending quote file exists but cannot be trusted; it is never overwritten. */
export class PendingQuoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PendingQuoteError';
  }
}

/** The mint already issued this quote's proofs once; see settleQuote (C1). */
export class QuoteAlreadyIssuedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuoteAlreadyIssuedError';
  }
}

/**
 * Any parseable pending quote, whatever its amount (C2). Only a MISSING
 * file means "no pending quote" (Codex round-2): a file that exists but is
 * unreadable or invalid may be the only record of an already-paid invoice,
 * so it aborts with a named error and is left exactly as found instead of
 * being silently treated as absent and overwritten by a later top-up.
 */
function readAnyPendingQuote(quoteFile: string): PendingQuote | undefined {
  if (!existsSync(quoteFile)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(quoteFile, 'utf8');
  } catch (err) {
    throw new PendingQuoteError(
      `pending quote file ${quoteFile} exists but could not be read (${err instanceof Error ? err.message : String(err)}); it may record a paid invoice, so it is left untouched`,
    );
  }
  let data: PendingQuote;
  try {
    data = JSON.parse(raw) as PendingQuote;
  } catch {
    throw new PendingQuoteError(
      `pending quote file ${quoteFile} is not valid JSON; it may record a paid invoice, so it is left untouched for manual recovery`,
    );
  }
  if (
    !(
      typeof data?.quote === 'string' &&
      typeof data?.request === 'string' &&
      Number.isInteger(data?.amount) &&
      data.amount > 0
    )
  ) {
    throw new PendingQuoteError(
      `pending quote file ${quoteFile} does not contain a valid quote; it may record a paid invoice, so it is left untouched for manual recovery`,
    );
  }
  return data;
}

/**
 * Wait for one quote to be paid, then mint its proofs into the wallet.
 *
 * State handling (C1): UNPAID keeps polling; PAID mints; ISSUED means the
 * mint already created the outputs once and this client's random secrets
 * for them are gone — polling it as "not paid" for 120s on every run (the
 * old behaviour) both lies and locks the wallet up. It is reported as its
 * own error and the quote file is left in place as the recovery record.
 * Legacy mints answer a `paid` boolean instead of a state; that maps to
 * PAID/UNPAID.
 *
 * The minted proofs are saved BEFORE the quote record is deleted (H5).
 */
async function settleQuote(
  wallet: Wallet,
  store: WalletFile,
  quote: PendingQuote,
  save: (s: WalletFile) => void,
  quoteFile: string,
) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const status = await wallet.checkMintQuoteBolt11(quote.quote);
    const raw = status as { state?: unknown; paid?: unknown };
    const state =
      typeof raw.state === 'string' ? raw.state : raw.paid === true ? 'PAID' : 'UNPAID';
    if (state === 'PAID') break;
    if (state === 'ISSUED') {
      throw new QuoteAlreadyIssuedError(
        `mint quote ${quote.quote} is already ISSUED: the mint created the proofs for it exactly once, and this client cannot restore them from the quote alone. Note a crash after the proofs were saved but before this file was cleared leaves the same state — check the wallet balance before assuming a loss. The quote file ${quoteFile} is left in place as the recovery record.`,
      );
    }
    if (Date.now() > deadline) throw new Error('mint quote not paid within 120s');
    await new Promise((r) => setTimeout(r, 1000));
  }
  const proofs = await wallet.mintProofs(quote.amount, quote.quote);
  store.proofs.push(...proofs);
  save(store);
  rmSync(quoteFile, { force: true });
  console.log(`minted ${quote.amount} ${UNIT}; balance now ${sumProofs(store.proofs)}`);
}

/**
 * Fund the wallet by `amount`. The mint quote is persisted BEFORE waiting
 * for payment (round-1 known limit): if the process dies after the invoice
 * was paid but before minting, the next run resumes the same quote instead
 * of paying for a second one. The persisted quote is cleared once minted
 * and only once the minted proofs are durably saved (H5).
 */
export async function topUp(
  wallet: Wallet,
  store: WalletFile,
  amount: number,
  save: (s: WalletFile) => void,
  quoteFile: string = QUOTE_FILE,
) {
  let quote = readPendingQuote(quoteFile, amount);
  if (!quote) {
    // C2: a pending quote for a DIFFERENT amount must never be overwritten
    // by the new one — if it was already paid, overwriting the file erases
    // the only record of it and the money is gone. Settle it first.
    const pending = readAnyPendingQuote(quoteFile);
    if (pending) {
      console.log(
        `a mint quote for ${pending.amount} ${UNIT} is still pending; settling it before creating a new one:`,
      );
      console.log(pending.request);
      await settleQuote(wallet, store, pending, save, quoteFile);
    }
    const created = await wallet.createMintQuoteBolt11(amount);
    quote = { quote: created.quote, request: created.request, amount };
    writeFileSync(quoteFile, JSON.stringify(quote), { mode: 0o600 });
    console.log(`mint quote ${quote.quote}: pay this Lightning invoice to fund the wallet:`);
    console.log(quote.request);
  } else {
    console.log(`resuming mint quote ${quote.quote} from the previous run:`);
    console.log(quote.request);
  }
  console.log('(test mint uses a FakeWallet: the invoice settles by itself, just wait)');
  await settleQuote(wallet, store, quote, save, quoteFile);
}

/** The slice of cashu-ts Wallet that paying needs (injectable for tests). */
export interface PaymentWallet {
  send(
    amount: number,
    proofs: Proof[],
    config?: { includeFees?: boolean },
  ): Promise<{ keep: Proof[]; send: Proof[] }>;
  receive(token: string): Promise<Proof[]>;
}

export interface CallResult {
  status: number;
  body: string;
  /** Value banked from the X-Cashu-Change header (0 when there was none). */
  change: number;
  /** Value banked from the X-Cashu-Refund header (0 when there was none). */
  refund: number;
  /** True when the payment token was returned to the wallet after a rejected call. */
  reclaimed: boolean;
  /**
   * The gate's error code when the call was rejected (`insufficient`,
   * `malformed_token`, ...), or `http_<status>` when the body carried none.
   * Undefined on a 200 (H3: the caller needs to see WHY a call failed).
   */
  error?: string;
}

/**
 * Pay for one call and keep the wallet file consistent on every path.
 *
 * The send proofs leave the store before the request; if the request fails,
 * they are recovered (rejected before redemption) or swapped back at the mint
 * (unknown outcome), and only printed as a last resort.
 */
export async function payForCall(
  url: string,
  price: number,
  wallet: PaymentWallet,
  store: WalletFile,
  save: (s: WalletFile) => void,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  ensureFunds?: () => Promise<void>,
  inflightFile?: string,
): Promise<CallResult> {
  let sent: { keep: Proof[]; send: Proof[] };
  try {
    sent = await wallet.send(price, store.proofs, { includeFees: true });
  } catch (err) {
    if (!ensureFunds) throw err;
    // The balance check only compares face value; the mint's swap fee can push
    // the real requirement above it. Top up once and retry.
    await ensureFunds();
    sent = await wallet.send(price, store.proofs, { includeFees: true });
  }
  store.proofs = sent.keep;
  save(store);
  const token = getEncodedToken({ mint: store.mint, proofs: sent.send, unit: store.unit });

  if (inflightFile) {
    // C3: journal the outgoing payment BEFORE the request leaves. The
    // send proofs are already out of the wallet file, so if the process
    // dies mid-call this record is the only pointer to them;
    // recoverInflight() swaps the token back on the next run.
    try {
      writeFileSync(
        inflightFile,
        JSON.stringify({ token, amount: price, url, at: new Date().toISOString() }),
        { mode: 0o600 },
      );
    } catch (err) {
      console.error(
        'paynut client: could not journal the in-flight payment; this call has no crash recovery',
        err,
      );
    }
  }

  let res: Response;
  try {
    // C10: never let fetch follow a redirect with the payment attached —
    // the X-Cashu header is a bearer token and a redirect target (another
    // host, a CDN, an open redirect) must not receive it. A 3xx answer is
    // handled below as a failed call and the token is reclaimed.
    res = await fetchImpl(url, { headers: { 'X-Cashu': token }, redirect: 'manual' });
  } catch (err) {
    const back = await wallet.receive(token).catch(() => undefined);
    if (back) {
      store.proofs.push(...back);
      save(store);
    } else {
      console.error(`payment did not reach the server and the token could not be reclaimed; keep it for recovery:\n${token}`);
    }
    throw err;
  }

  const changeHeader = res.headers.get('x-cashu-change');
  let change = 0;
  if (changeHeader) {
    // Receive and save are separate failure domains (Codex round-2): if
    // receive() fails the header token is still unspent and worth printing;
    // if receive() succeeds but save() fails, the header token is SPENT —
    // printing it would hand the user a worthless recovery record while
    // the real proofs evaporate with the process. Print the proofs then.
    let changeProofs: Proof[] | undefined;
    try {
      changeProofs = await wallet.receive(changeHeader);
    } catch {
      console.error(`could not bank the change token; keep it for recovery:\n${changeHeader}`);
    }
    if (changeProofs) {
      store.proofs.push(...changeProofs);
      change = sumProofs(changeProofs);
      try {
        save(store);
      } catch {
        console.error(
          `change was received but the wallet could not be saved; keep these proofs for recovery:\n${JSON.stringify(changeProofs)}`,
        );
      }
    }
  }

  // PN-N2: a server whose handler failed after settlement refunds the kept
  // amount in this header. Bank it like change: it is the price coming back.
  const refundHeader = res.headers.get('x-cashu-refund');
  let refund = 0;
  if (refundHeader) {
    // Same split as the change path above: a save() failure after a
    // successful receive() must print the received proofs, not the spent
    // header token.
    let refundProofs: Proof[] | undefined;
    try {
      refundProofs = await wallet.receive(refundHeader);
    } catch {
      console.error(`could not bank the refund token; keep it for recovery:\n${refundHeader}`);
    }
    if (refundProofs) {
      store.proofs.push(...refundProofs);
      refund = sumProofs(refundProofs);
      try {
        save(store);
      } catch {
        console.error(
          `refund was received but the wallet could not be saved; keep these proofs for recovery:\n${JSON.stringify(refundProofs)}`,
        );
      }
    }
  }

  // C12: a connection drop while reading the body must not skip the
  // reclaim logic below — the payment proofs are still recoverable.
  const body = await res.text().catch(() => '');
  let reclaimed = false;
  let error: string | undefined;
  if (res.status !== 200) {
    let reason: string | undefined;
    try {
      reason = (JSON.parse(body) as { error?: string }).error;
    } catch {
      // not a paynut error body
    }
    error = reason ?? `http_${res.status}`;

    // H3: only the gate's PRE-REDEEM rejection codes prove the presented
    // proofs were never burned, so they are the only ones that may be
    // re-banked. The old test was `status === 400 || <reason list>`, which
    // re-banked spent proofs on any 400 and bricked the wallet.
    //
    // `insufficient_after_fees` is excluded (the gate already refunded it via
    // X-Cashu-Change) and `redeem_failed` is excluded (unknown outcome).
    const untouched = [
      MALFORMED_TOKEN_ERROR,
      'insufficient',
      'untrusted_mint',
      'wrong_unit',
    ].includes(reason ?? '');

    if (untouched) {
      // The gate rejected before redeeming, so these proofs were never spent.
      store.proofs.push(...sent.send);
      save(store);
      reclaimed = true;
    } else {
      // Redemption was attempted: the token is either burned or its outcome
      // is unknown. ALWAYS try to swap it back (PN-N2: a banked change token
      // must not stand in for the price and skip this), and when the swap
      // fails, print the token as the recovery record: refunded or not.
      const back = await wallet.receive(token).catch(() => undefined);
      if (back) {
        store.proofs.push(...back);
        save(store);
        reclaimed = true;
      } else {
        console.error(
          `payment was settled but the call failed with status ${res.status}` +
            `${refund ? `; a refund token worth ${refund} was banked` : ''}` +
            `; keep the payment token for recovery:\n${token}`,
        );
      }
    }
  }
  if (inflightFile && (res.status === 200 || reclaimed)) {
    // The payment is fully accounted for — served, or the proofs came
    // back — so the crash-recovery record has done its job. In every
    // other outcome it stays, and the next run retries the swap (C3).
    rmSync(inflightFile, { force: true });
  }
  return { status: res.status, body, change, refund, reclaimed, error };
}

/**
 * Best-effort adapter for cashu-ts's proof-state check. Returns undefined when
 * the installed build has no checkProofsStates method, so the caller falls
 * back to "newest backup wins" without a mint round trip (H6).
 */
async function buildUnspentCheck(wallet: Wallet): Promise<UnspentCheck | undefined> {
  const candidate = wallet as unknown as {
    checkProofsStates?: (proofs: Proof[]) => Promise<Array<{ state?: string }>>;
  };
  if (typeof candidate.checkProofsStates !== 'function') return undefined;
  const check = candidate.checkProofsStates.bind(candidate);
  return async (proofs: Proof[]) => {
    if (proofs.length === 0) return true;
    const states = await check(proofs);
    return states.every((s) => String(s.state).toUpperCase() === 'UNSPENT');
  };
}

async function main() {
  const { url, topupAmount } = parseArgs(process.argv.slice(2));

  // C10: a Cashu token is bearer money; do not send it over plaintext http
  // to a remote host. Localhost demo endpoints are the exception.
  const target = new URL(url);
  if (
    target.protocol === 'http:' &&
    !['localhost', '127.0.0.1', '::1', '[::1]'].includes(target.hostname)
  ) {
    throw new Error(
      `refusing to pay over plaintext http to ${target.hostname}; use an https endpoint`,
    );
  }

  // One CLI process at a time against this wallet file (C6). The 'exit'
  // hook covers every return and throw path out of main().
  const releaseLock = acquireWalletLock(LOCK_FILE);
  process.once('exit', releaseLock);

  const wallet = new Wallet(MINT, { unit: UNIT });
  await wallet.loadMint();
  const checkUnspent = await buildUnspentCheck(wallet);
  const store = await loadStoreChecked(STORE, MINT, checkUnspent);
  const save = (s: WalletFile) => saveStore(STORE, s);
  await recoverInflight(wallet, store, save, INFLIGHT_FILE);

  let res = await fetch(url);
  if (res.status === 200) {
    console.log('endpoint answered for free:', await res.text());
    return;
  }
  if (res.status !== 402) {
    console.log(`unexpected status ${res.status}:`, await res.text());
    return;
  }
  const quoteBody = (await res.json()) as { paynut: { price: number; mints: string[] } };
  const price = quoteBody.paynut.price;
  console.log(`endpoint wants ${price} ${UNIT} (mints: ${quoteBody.paynut.mints.join(', ')})`);
  if (!quoteBody.paynut.mints.map(normalizeMintUrl).includes(MINT)) {
    throw new Error(`endpoint does not accept our mint ${MINT}`);
  }
  if (sumProofs(store.proofs) < price) {
    console.log(`balance ${sumProofs(store.proofs)} < ${price}; topping up ${topupAmount}`);
    await topUp(wallet, store, topupAmount, save);
  }

  const result = await payForCall(
    url,
    price,
    wallet,
    store,
    save,
    fetch,
    () => topUp(wallet, store, topupAmount, save),
    INFLIGHT_FILE,
  );
  if (result.change) console.log(`got change worth ${result.change} ${UNIT}`);
  if (result.refund) console.log(`got a refund worth ${result.refund} ${UNIT}`);
  if (result.error) console.log(`gate rejected with: ${result.error}`);
  console.log(`status ${result.status}`);
  console.log(result.body);
  console.log(`wallet balance after call: ${sumProofs(store.proofs)} ${UNIT}`);
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}