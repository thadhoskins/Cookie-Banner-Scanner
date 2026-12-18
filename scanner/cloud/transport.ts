// The channels between the hub and the scanners, as interfaces. aws.ts implements them with
// SQS, S3 and ECS; the in-memory versions here run the same protocol in tests and in one process.
import { randomUUID } from "node:crypto";

export interface QueueMessage {
  id: string;
  body: string;
  receiptHandle: string;
  /** How many times this message has been received, this time included. */
  receiveCount: number;
  /** Who sent it (SQS SenderId: the IAM role's id and session). */
  senderId?: string;
}

/** A queue a consumer pulls from. */
export interface InQueue {
  receive(opts: { max: number; waitSeconds: number; visibilitySeconds?: number }): Promise<QueueMessage[]>;
  delete(m: QueueMessage): Promise<void>;
  /** Keep a message hidden for this many more seconds (0 = visible again now). */
  setVisibility(m: QueueMessage, seconds: number): Promise<void>;
}

export interface OutMessage { body: string; groupId?: string; dedupId?: string }
/** A queue a producer sends to. */
export interface OutQueue { send(messages: OutMessage[]): Promise<void> }

export interface Blobs {
  put(key: string, body: Buffer | string, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  /** A short-lived link for a browser (S3: presigned GET). */
  link?(key: string, seconds: number): Promise<string>;
}

// ---------------------------------------------------------------- in memory

interface Held { m: QueueMessage; visibleAt: number; groupId?: string; dedupId?: string; receives: number; sentAt: number }

/**
 * An SQS-like queue: visibility timeouts, receive counts, a dead-letter queue after maxReceives,
 * and FIFO behaviour when messages have a group id (one message of a group in flight at a time;
 * duplicates by dedupId dropped).
 */
export class MemoryQueue implements InQueue, OutQueue {
  private items: Held[] = [];
  private seen = new Set<string>();
  readonly deadLetters: QueueMessage[] = [];
  constructor(readonly name = "queue", private opts: { maxReceives?: number; visibilitySeconds?: number; senderId?: string; now?: () => number } = {}) {}
  private now() { return this.opts.now?.() ?? Date.now(); }

  async send(messages: OutMessage[]) {
    for (const x of messages) {
      if (x.dedupId) { if (this.seen.has(x.dedupId)) continue; this.seen.add(x.dedupId); }
      const id = randomUUID();
      this.items.push({ m: { id, body: x.body, receiptHandle: "", receiveCount: 0, senderId: this.opts.senderId }, visibleAt: 0, groupId: x.groupId, dedupId: x.dedupId, receives: 0, sentAt: this.now() });
    }
  }

  async receive({ max, waitSeconds, visibilitySeconds }: { max: number; waitSeconds: number; visibilitySeconds?: number }): Promise<QueueMessage[]> {
    const end = this.now() + waitSeconds * 1000;
    for (;;) {
      // Always yield to the event loop, as a network call would.
      await new Promise((r) => setImmediate(r));
      const got = this.take(max, visibilitySeconds ?? this.opts.visibilitySeconds ?? 30);
      if (got.length || this.now() >= end) return got;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  private take(max: number, vis: number): QueueMessage[] {
    const now = this.now();
    const busyGroups = new Set(this.items.filter((h) => h.groupId && h.visibleAt > now && h.receives > 0).map((h) => h.groupId));
    const out: QueueMessage[] = [];
    for (const h of [...this.items]) {
      if (out.length >= max) break;
      if (h.visibleAt > now) continue;
      if (h.groupId && busyGroups.has(h.groupId)) continue;
      if (this.opts.maxReceives && h.receives >= this.opts.maxReceives) {
        this.items.splice(this.items.indexOf(h), 1);
        this.deadLetters.push(h.m);
        continue;
      }
      h.receives++;
      h.visibleAt = now + vis * 1000;
      h.m = { ...h.m, receiptHandle: randomUUID(), receiveCount: h.receives };
      if (h.groupId) busyGroups.add(h.groupId);
      out.push(h.m);
    }
    return out;
  }

  async delete(m: QueueMessage) {
    const i = this.items.findIndex((h) => h.m.receiptHandle === m.receiptHandle);
    if (i >= 0) this.items.splice(i, 1);
  }

  async setVisibility(m: QueueMessage, seconds: number) {
    const h = this.items.find((x) => x.m.receiptHandle === m.receiptHandle);
    if (h) h.visibleAt = this.now() + seconds * 1000;
  }

  /** Messages not yet deleted (visible or in flight). */
  get size() { return this.items.length; }
  /** Everything waiting, for tests. */
  bodies() { return this.items.map((h) => h.m.body); }
  /** Take every message now and delete it (for draining a report queue in tests). */
  async drain(): Promise<QueueMessage[]> {
    const all = this.items.splice(0).map((h) => ({ ...h.m, receiveCount: h.receives + 1 }));
    return all;
  }
}

export class MemoryBlobs implements Blobs {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();
  async put(key: string, body: Buffer | string, contentType: string) { this.objects.set(key, { body: Buffer.isBuffer(body) ? body : Buffer.from(body), contentType }); }
  async get(key: string) { return this.objects.get(key)?.body ?? null; }
  async link(key: string) { return `memory://${key}`; }
}
