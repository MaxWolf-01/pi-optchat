import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../store.ts';
import type { Event } from './protocol.ts';

type Message = Pick<Event, 'text' | 'parent' | 'count' | 'quiet' | 'user'> & { id?: string };
type Journal = { ackedSeq: number; events: Event[]; held: Record<string, Message> };

// A single unacknowledgeable report would block every later one on reconnect. Bound the encoded
// payload at replay (including existing journals), leaving room below the 4M frame limit.
function forWire(event: Event): Event {
  if (Buffer.byteLength(JSON.stringify(event)) <= 2_000_000) return event;
  const chats = new Set<string>();
  for (const [, id] of event.text.matchAll(/^\[([a-f0-9]{8})(?= · |\])/gm)) {
    chats.add(`zoom("${id}")`);
    if (chats.size === 64) break;
  }
  const where = chats.size ? [...chats].join(', ') : 'the full transcript on the worker';
  return { ...event, text: `${event.text.slice(0, 4000).toWellFormed()}…\n\nRemote report too large to send in full. See ${where}.` };
}

/** Only the oldest unacknowledged event is on the wire. Home uses its stable ID as a PendingReports receipt. */
export class Outbox {
  private readonly file: string;
  private journal: Journal;
  constructor(dir: string, private readonly publish: (event: Event) => void) {
    this.file = join(dir, 'outbox.json');
    this.journal = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : { ackedSeq: 0, events: [], held: {} };
    // As for local PendingReports, release partial groups if the worker restarted.
    for (const [key, message] of Object.entries(this.journal.held)) this.record(message, key);
  }
  get empty() { return !this.journal.events.length && !Object.keys(this.journal.held).length; }
  onChange?: () => void;
  private save(next: Journal) {
    atomicWrite(this.file, JSON.stringify(next));
    this.journal = next; this.onChange?.();
  }
  replay() { if (this.journal.events.length) this.publish(forWire(this.journal.events[0])); }
  hold(key: string, message?: Message) {
    const held = { ...this.journal.held };
    if (message) held[key] = { ...message, parent: held[key]?.parent ?? message.parent };
    else if (held[key]) delete held[key];
    else return;
    this.save({ ...this.journal, held });
  }
  record(message: Message, batch?: string) {
    const { ackedSeq, events } = this.journal, held = { ...this.journal.held };
    // Recovery may find both the run's delivery intent and the resulting event (including a released hold).
    if (message.id && events.some(event => event.id === message.id)) return;
    // The window belongs to the group even if its first member has already been deleted.
    if (batch) {
      message = { ...message, parent: held[batch]?.parent ?? message.parent };
      delete held[batch];
    }
    this.save({ ackedSeq, held, events: [...events, { ...message, seq: ackedSeq + events.length + 1, id: message.id ?? randomUUID() }] });
    if (!events.length) this.replay();
  }
  ack(seq: number) {
    if (this.journal.events[0]?.seq !== seq) return;
    this.save({ ...this.journal, ackedSeq: seq, events: this.journal.events.slice(1) });
    this.replay();
  }
}
