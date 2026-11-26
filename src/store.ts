/**
 * paynut proof journal (C1/C2).
 *
 * Cashu proofs are bearer money and cashu-ts keeps no proof store: the moment
 * `wallet.receive()` returns, the redeemed value exists only as JS objects in
 * this process. A crash between that return and whatever the app does with the
 * proofs destroys the money outright — nobody, including the gate, can spend
 * it again.
 *
 * This module is the durable side of that: an append-only JSONL file, one
 * record per line, written with `writeSync` + `fdatasyncSync` so a record is
 * on stable storage before the next statement runs. `readAll()` parses the
 * file back so a restarted process can see what the previous one did.
 *
 * Record types written by the gate:
 *   { type: 'redeem_started',  at, tokenHash }
 *   { type: 'redeemed',        at, mint, tokenHash, proofs, changeProofs }
 *   { type: 'redeem_failed',   at, tokenHash, detail }
 *   { type: 'redeem_refunded', at, mint, tokenHash, proofs, received, changeToken }
 *
 * A `redeem_started` with no matching completion is the crash marker: the mint
 * may or may not have burned the presented proofs, so the gate refuses to
 * retry that token (see CashuGate.verifyPayment).
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  fdatasyncSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

/**
 * The seam the gate writes through. Kept deliberately tiny so a caller can
 * swap in a database, a queue, or a test double without pulling in fs.
 */
export interface ProofStore {
  /** Append one record. Must be durable by the time it returns. */
  append(entry: unknown): void;
  /**
   * Optional. When present the gate can recover a previous process's records
   * (crash markers, already-redeemed tokens) instead of redeeming blind.
   */
  readAll?(): unknown[];
}

/** One journal line. Extra fields are allowed and preserved. */
export interface JournalEntry {
  type: string;
  at: string;
  tokenHash?: string;
  mint?: string;
  proofs?: unknown;
  changeProofs?: unknown;
  received?: number;
  changeToken?: string;
  detail?: string;
  [key: string]: unknown;
}

/**
 * Append-only JSONL proof journal.
 *
 *   const store = new FileProofStore('./paynut-proofs.jsonl');
 *   const gate = new CashuGate({ price: 5, mints: [MINT], proofStore: store });
 *
 * The file is bearer money: it holds proof secrets. It is created 0600 and
 * should be gitignored like the client wallet file.
 */
export class FileProofStore implements ProofStore {
  readonly file: string;
  private fd?: number;

  constructor(file: string) {
    this.file = file;
  }

  /**
   * Open the journal once and keep the descriptor. On first open a torn
   * final line (a crash mid-append left a fragment with no newline) is cut
   * back to the last complete line (S1): left in place, the next append
   * would be glued onto the fragment and BOTH records would be lost.
   */
  private ensureOpen(): number {
    if (this.fd !== undefined) return this.fd;
    const dir = dirname(this.file);
    const dirCreated = Boolean(dir && dir !== '.' && !existsSync(dir));
    if (dirCreated) {
      // The journal is bearer money; its folder is owner-only (S4).
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const existed = existsSync(this.file);
    const fd = openSync(this.file, 'a+', 0o600);
    try {
      // mode only applies at creation; tighten an existing loose file (S4).
      chmodSync(this.file, 0o600);
    } catch {
      // Best effort: a filesystem that refuses chmod must not stop payments.
    }
    const size = fstatSync(fd).size;
    if (size > 0) {
      const tail = Buffer.alloc(1);
      readSync(fd, tail, 0, 1, size - 1);
      if (tail[0] !== 0x0a) {
        // No trailing newline: the final record is either complete but
        // unterminated (a writer died after the JSON, before the newline)
        // or torn mid-write. Scan back to the previous newline — the whole
        // file if needed. (Codex round-2: the old scan covered only the
        // last 64 KiB, so a longer torn record truncated the ENTIRE
        // journal to zero, and a complete unterminated record that
        // readAll() happily accepts was silently deleted.)
        let keep = 0;
        let pos = size;
        while (pos > 0) {
          const len = Math.min(pos, 64 * 1024);
          const chunk = Buffer.alloc(len);
          readSync(fd, chunk, 0, len, pos - len);
          const lastNl = chunk.lastIndexOf(0x0a);
          if (lastNl >= 0) {
            keep = pos - len + lastNl + 1;
            break;
          }
          pos -= len;
        }
        const frag = Buffer.alloc(size - keep);
        readSync(fd, frag, 0, frag.length, keep);
        let complete = false;
        try {
          JSON.parse(frag.toString('utf8').trim());
          complete = true;
        } catch {
          complete = false;
        }
        if (complete) {
          // A whole record: keep it, just terminate the line so the next
          // append starts on a fresh line instead of gluing onto it.
          writeSync(fd, '\n');
          fdatasyncSync(fd);
        } else {
          console.error(
            `paynut: journal ${this.file} ends in a torn line; dropping ${size - keep} bytes of the incomplete record`,
          );
          ftruncateSync(fd, keep);
          fdatasyncSync(fd);
        }
      }
    }
    if (!existed || dirCreated) {
      // Make the file's own directory entry durable too (S2).
      try {
        const dirFd = openSync(dir && dir !== '.' ? dir : '.', 'r');
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Some filesystems refuse directory fsync; the data fsyncs still hold.
      }
    }
    this.fd = fd;
    return fd;
  }

  append(entry: unknown): void {
    const fd = this.ensureOpen();
    // One line, one record, written and flushed to stable storage before
    // this returns (S2): the gate acts on these records — most importantly
    // it calls the mint right after `redeem_started` — so an OS-cache-only
    // write that a power loss could drop is not durable enough. writeSync
    // may write fewer bytes than asked (Codex round-2), so loop until the
    // whole line is out before flushing.
    const buf = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');
    let written = 0;
    while (written < buf.length) {
      written += writeSync(fd, buf, written, buf.length - written);
    }
    fdatasyncSync(fd);
  }

  readAll(): unknown[] {
    if (!existsSync(this.file)) return [];
    const raw = readFileSync(this.file, 'utf8');
    const lines = raw.split('\n');
    const out: unknown[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed));
      } catch {
        // A torn final line (crash mid-append) is expected; any OTHER bad
        // line is corruption worth an operator's attention (S3) — a dropped
        // `redeem_aborted` would otherwise refuse that token forever.
        const isLast = i === lines.length - 1 || lines.slice(i + 1).every((l) => !l.trim());
        console.error(
          `paynut: skipping unparseable journal line ${i + 1} in ${this.file}${isLast ? ' (torn final line)' : ''}`,
        );
      }
    }
    return out;
  }
}

/** Convenience: every journal record written for one token hash. */
export function entriesFor(store: ProofStore, tokenHash: string): JournalEntry[] {
  const all = store.readAll?.() ?? [];
  const out: JournalEntry[] = [];
  for (const raw of all) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as JournalEntry;
    if (entry.tokenHash === tokenHash) out.push(entry);
  }
  return out;
}
