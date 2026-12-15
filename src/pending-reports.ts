import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { record } from './core/cache.ts';
import type { Memory } from './memory.ts';
import { atomicWrite } from './store.ts';

/** `id` makes retries idempotent by event, `once` by text when there is no id.
 * `quiet`: the main agent reads the report on its next turn instead of taking one for it. */
export type ReportOptions = { id?: string; once?: boolean; count?: number; quiet?: boolean };
export type Report = Readonly<{ text: string } & Omit<ReportOptions, 'once'>>;
type Item = Report & { readonly batch?: string };
type History = Pick<Memory, 'root'>;
const isReady = (r: Item) => r.batch === undefined;

export const REPORT_RECEIPT = 'report:';
/** The id namespace cannot collide with a legacy SHA-256 text receipt. */
export const reportReceipt = ({ text, id }: Report) => REPORT_RECEIPT + (id === undefined ? createHash('sha256').update(text).digest('hex') : `id:${id}`);

/** Journals written before batches held plain strings. */
const isPendingReport = (s: unknown): s is string | Report =>
  typeof s === 'string' || record(s) && typeof s.text === 'string' && (s.id === undefined || typeof s.id === 'string')
    && (s.count === undefined || typeof s.count === 'number') && (s.quiet === undefined || typeof s.quiet === 'boolean');

const journal = (directory: string) => join(directory, 'pending-reports.json');
function readJournal(file: string) {
  const saved: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  if (!Array.isArray(saved) || !saved.every(isPendingReport)) throw new Error('Invalid pending report journal.');
  return saved;
}
/** Should Main wake up to recover reports? A crash frees even a partial batch to be delivered. */
export const hasPendingReports = (directory: string) => readJournal(journal(directory)).length > 0;

/** Main's reports between arrival and logging in memory. A partial batch is durable but not ready to send. */
export class PendingReports {
  private readonly file: string;
  private items: Item[];
  /** Only this Pi's queue: Esc or a dequeue can clear a steer unseen. */
  private readonly steering = new Set<Report>();
  constructor(directory: string) {
    this.file = journal(directory);
    // A crash ended the wait for unfinished siblings: drop the batch markers and deliver what we have.
    this.items = readJournal(this.file).map(s => typeof s === 'string' ? { text: s } : { text: s.text, id: s.id, count: s.count, quiet: s.quiet });
  }
  private save(next: Item[]) {
    atomicWrite(this.file, JSON.stringify(next));
    this.items = next;
    for (const report of this.steering) if (!next.includes(report)) this.steering.delete(report);
  }
  get length() { return this.items.length; }
  get ready(): Report[] { return this.items.filter(isReady); }
  get steered(): Report[] { return this.items.filter(r => this.steering.has(r)); }
  /** A steer into a running turn takes the quiet reports with it, ahead of the report that woke the agent. */
  beginSend(report: Report, busy: boolean) {
    if (!busy || report.quiet) {
      this.steering.delete(report); // A retry, including a quiet one, is no longer waiting in the steering queue.
      return [report];
    }
    const queue = this.ready.filter(r => r.quiet && !this.steering.has(r));
    queue.push(report);
    for (const item of queue) this.steering.add(item);
    return queue;
  }
  isQuiet(receipt: string | undefined) { return this.items.some(r => r.quiet && reportReceipt(r) === receipt); }
  recover(memory: History) {
    const logged = new Set(memory.root.map(e => e.receipt));
    this.save(this.items.filter(r => !logged.has(reportReceipt(r))));
  }
  record(text: string, memory: History, { once, ...options }: ReportOptions = {}): Report | undefined {
    const report = { text, ...options };
    if (once || report.id !== undefined) {
      const receipt = reportReceipt(report);
      if (memory.root.some(e => e.receipt === receipt) || this.items.some(r => reportReceipt(r) === receipt)) return;
    }
    this.save([...this.items, report]);
    return report;
  }
  hold(batch: string, texts: string[]) {
    const next = this.items.filter(r => r.batch !== batch);
    if (texts.length) next.push({ text: texts.join('\n\n'), count: texts.length, batch });
    this.save(next);
  }
  /** A retry after a lost steer can arrive twice. Only legacy reports can have multiple deliveries per receipt. */
  receiptFor(report: Report, memory: History, unlogged: readonly string[]) {
    const receipt = reportReceipt(report), copies = unlogged.filter(r => r === receipt).length;
    if (report.id === undefined) {
      const pending = this.items.filter(r => isReady(r) && r.id === undefined && r.text === report.text);
      if (pending.length > copies) return receipt;
    }
    if (!copies && !memory.root.some(e => e.receipt === receipt)) return receipt;
  }
  acknowledge(receipt: string) {
    const index = this.items.findIndex(r => isReady(r) && reportReceipt(r) === receipt);
    if (index >= 0) this.save(this.items.toSpliced(index, 1));
  }
}
