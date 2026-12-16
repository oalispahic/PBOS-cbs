// TCP framing (2-byte big-endian length header) and a client for ISO 8583
// host links, with request/response matching, timeouts and auto-reconnect.

import { EventEmitter } from 'node:events';
import net from 'node:net';
import { IsoMessage } from './codec.ts';

export function encodeFrame(message: string): Buffer {
  const body = Buffer.from(message, 'latin1');
  if (body.length > 0xffff) throw new Error('frame larger than 65535 bytes');
  const header = Buffer.alloc(2);
  header.writeUInt16BE(body.length);
  return Buffer.concat([header, body]);
}

/** Accumulates TCP chunks and yields complete messages. */
export class FrameDecoder {
  private buffer = Buffer.alloc(0);

  push(chunk: Buffer): string[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const out: string[] = [];
    while (this.buffer.length >= 2) {
      const len = this.buffer.readUInt16BE(0);
      if (this.buffer.length < 2 + len) break;
      out.push(this.buffer.subarray(2, 2 + len).toString('latin1'));
      this.buffer = this.buffer.subarray(2 + len);
    }
    return out;
  }
}

/** The key a response is matched on: response MTI + STAN + terminal. */
export function matchKey(mti: string, stan: string, terminal: string): string {
  return `${mti}:${stan.trim()}:${terminal.trim()}`;
}

export type Exchange = {
  request: IsoMessage;
  response: IsoMessage;
  rawRequest: string;
  rawResponse: string;
  latencyMs: number;
};

type Pending = {
  resolve: (e: Exchange) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  sentAt: number;
  request: IsoMessage;
  rawRequest: string;
};

export type LinkStats = {
  name: string;
  host: string;
  port: number;
  connected: boolean;
  connectedSince: string | null;
  sent: number;
  received: number;
  timeouts: number;
  errors: number;
  lastError: string | null;
  lastLatencyMs: number | null;
  inFlight: number;
};

/**
 * A persistent connection to an ISO 8583 host (the CBS, or the gateway's
 * terminal channel). Reconnects on its own; callers just await request().
 */
export class IsoLink extends EventEmitter {
  private socket: net.Socket | null = null;
  private decoder = new FrameDecoder();
  private pending = new Map<string, Pending>();
  private closedByUser = false;
  private reconnectDelay = 1000;
  readonly stats: LinkStats;
  private readonly timeoutMs: number;

  constructor(opts: { name: string; host: string; port: number; timeoutMs?: number }) {
    super();
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.stats = {
      name: opts.name,
      host: opts.host,
      port: opts.port,
      connected: false,
      connectedSince: null,
      sent: 0,
      received: 0,
      timeouts: 0,
      errors: 0,
      lastError: null,
      lastLatencyMs: null,
      inFlight: 0,
    };
  }

  connect(): void {
    this.closedByUser = false;
    const socket = net.createConnection({ host: this.stats.host, port: this.stats.port });
    this.socket = socket;
    socket.setNoDelay(true);
    socket.on('connect', () => {
      this.stats.connected = true;
      this.stats.connectedSince = new Date().toISOString();
      this.reconnectDelay = 1000;
      this.emit('up');
    });
    socket.on('data', (chunk) => {
      for (const raw of this.decoder.push(chunk)) this.onMessage(raw);
    });
    socket.on('error', (err) => {
      this.stats.errors++;
      this.stats.lastError = err.message;
    });
    socket.on('close', () => {
      const wasUp = this.stats.connected;
      this.stats.connected = false;
      this.stats.connectedSince = null;
      this.socket = null;
      this.decoder = new FrameDecoder();
      for (const [key, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('link closed while waiting for response'));
        this.pending.delete(key);
      }
      this.stats.inFlight = 0;
      if (wasUp) this.emit('down');
      if (!this.closedByUser) {
        setTimeout(() => this.connect(), this.reconnectDelay);
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10000);
      }
    });
  }

  close(): void {
    this.closedByUser = true;
    this.socket?.destroy();
  }

  private onMessage(raw: string): void {
    this.stats.received++;
    let msg: IsoMessage;
    try {
      msg = IsoMessage.unpack(raw);
    } catch (err) {
      this.stats.errors++;
      this.stats.lastError = `unparseable response: ${(err as Error).message}`;
      return;
    }
    const key = matchKey(msg.mti, msg.f(11), msg.f(41));
    const p = this.pending.get(key);
    if (!p) {
      this.emit('unmatched', msg);
      return;
    }
    this.pending.delete(key);
    this.stats.inFlight = this.pending.size;
    clearTimeout(p.timer);
    const latencyMs = Date.now() - p.sentAt;
    this.stats.lastLatencyMs = latencyMs;
    p.resolve({ request: p.request, response: msg, rawRequest: p.rawRequest, rawResponse: raw, latencyMs });
  }

  request(msg: IsoMessage, timeoutMs = this.timeoutMs): Promise<Exchange> {
    if (!this.socket || !this.stats.connected) {
      return Promise.reject(new Error(`link ${this.stats.name} is down`));
    }
    const rawRequest = msg.pack();
    const key = matchKey(msg.responseMti(), msg.f(11), msg.f(41));
    if (this.pending.has(key)) return Promise.reject(new Error(`a request with key ${key} is already in flight`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        this.stats.inFlight = this.pending.size;
        this.stats.timeouts++;
        reject(new TimeoutError(`no response from ${this.stats.name} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(key, { resolve, reject, timer, sentAt: Date.now(), request: msg, rawRequest });
      this.stats.inFlight = this.pending.size;
      this.stats.sent++;
      this.socket!.write(encodeFrame(rawRequest));
    });
  }
}

export class TimeoutError extends Error {}
