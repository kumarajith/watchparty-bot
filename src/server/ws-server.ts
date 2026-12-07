import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';

export interface ExtensionStateMessage {
  type: 'state';
  tabId: number;
  source: string;
  data: {
    currentTime: number;
    duration: number;
    paused: boolean;
    title: string;
  };
}

export interface ExtensionCommandMessage {
  type: 'command';
  tabId: number | null;
  action: 'play' | 'pause' | 'seek' | 'seekRelative' | 'getState';
  value?: number;
}

type StateHandler = (msg: ExtensionStateMessage) => void;

// Only the companion Chrome extension on this machine should reach the server.
const BIND_HOST = '127.0.0.1';
// State messages are a few hundred bytes; ws defaults to 100 MiB.
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_TITLE_LENGTH = 256;
const MAX_SOURCE_LENGTH = 32;

/**
 * Browsers send an Origin header on every WebSocket handshake, so checking it
 * stops ordinary web pages from connecting to ws://localhost and replacing the
 * extension's connection. Extension service workers send chrome-extension://<id>.
 */
function isAllowedOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  return typeof origin === 'string' && origin.startsWith('chrome-extension://');
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Validates and normalises an incoming state message; returns null if it is malformed. */
function parseStateMessage(raw: unknown): ExtensionStateMessage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== 'state') return null;
  if (typeof msg.tabId !== 'number' || !Number.isSafeInteger(msg.tabId)) return null;
  if (typeof msg.source !== 'string' || msg.source.length === 0) return null;
  if (typeof msg.data !== 'object' || msg.data === null) return null;

  const data = msg.data as Record<string, unknown>;
  const title = typeof data.title === 'string' && data.title.trim() ? data.title : 'Unknown';

  return {
    type: 'state',
    tabId: msg.tabId,
    source: msg.source.slice(0, MAX_SOURCE_LENGTH),
    data: {
      currentTime: Math.max(0, finiteNumber(data.currentTime)),
      duration: Math.max(0, finiteNumber(data.duration)),
      paused: Boolean(data.paused),
      title: title.slice(0, MAX_TITLE_LENGTH),
    },
  };
}

export class WsServer {
  private wss: WebSocketServer | null = null;
  private client: WebSocket | null = null;
  private stateHandler: StateHandler | null = null;

  start(port: number): void {
    this.wss = new WebSocketServer({ host: BIND_HOST, port, maxPayload: MAX_PAYLOAD_BYTES });
    console.log(`[WS] Server listening on ws://${BIND_HOST}:${port}`);

    this.wss.on('connection', (ws, req) => {
      if (!isAllowedOrigin(req)) {
        console.warn(`[WS] Rejected connection from origin: ${req.headers.origin ?? '(none)'}`);
        ws.close(1008, 'Origin not allowed');
        return;
      }

      console.log('[WS] Extension connected');
      this.client = ws;

      ws.on('message', (raw) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString());
        } catch {
          console.error('[WS] Failed to parse message');
          return;
        }
        const msg = parseStateMessage(parsed);
        if (msg && this.stateHandler) {
          this.stateHandler(msg);
        }
      });

      ws.on('close', () => {
        console.log('[WS] Extension disconnected');
        if (this.client === ws) this.client = null;
      });

      ws.on('error', (err) => {
        console.error('[WS] Connection error:', err.message);
      });
    });
  }

  onState(handler: StateHandler): void {
    this.stateHandler = handler;
  }

  sendCommand(cmd: ExtensionCommandMessage): void {
    if (!this.client || this.client.readyState !== WebSocket.OPEN) {
      console.warn('[WS] No extension connected, command dropped');
      return;
    }
    this.client.send(JSON.stringify(cmd));
  }

  get isConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.client?.close();
    this.wss?.close();
  }
}
