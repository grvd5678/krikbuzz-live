import { Server as HttpServer } from 'http';
import { URL } from 'url';
import { WebSocket, WebSocketServer } from 'ws';
import { Storage } from '../db/storage';
import { BallEvent } from '../types';
import { PubSub } from '../services/pubsub';

export type WsBroadcastEvent =
  | ({ type: 'ball' } & BallEvent)
  | { type: 'commentary'; matchId: string; seq: number; commentary: string }
  | { type: 'chat'; matchId: string; message: unknown }
  | { type: 'leaderboard'; matchId: string; leaderboard: unknown }
  | { type: 'innings_summary'; matchId: string; innings: number; highlights: string[] };

export class MatchWebSocketHub {
  private wss: WebSocketServer;
  private matchUnsubscribes = new Map<string, () => void>();
  private clientsByMatch = new Map<string, Set<WebSocket>>();

  constructor(
    server: HttpServer,
    private storage: Storage,
    private pubsub: PubSub
  ) {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (ws, req) => {
      void this.handleConnection(ws, req.url || '/ws');
    });
  }

  private ensureMatchSubscription(matchId: string): void {
    if (this.matchUnsubscribes.has(matchId)) return;
    const channel = `match:${matchId}`;
    const unsub = this.pubsub.subscribe(channel, (payload) => {
      const event = payload as WsBroadcastEvent;
      const clients = this.clientsByMatch.get(matchId);
      if (!clients) return;
      const serialized = JSON.stringify(event);
      for (const client of clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(serialized);
        }
      }
    });
    this.matchUnsubscribes.set(matchId, unsub);
  }

  private async handleConnection(ws: WebSocket, rawUrl: string): Promise<void> {
    const parsed = new URL(rawUrl, 'http://localhost');
    const matchId = parsed.searchParams.get('matchId') || 'demo';
    const sinceParam = parsed.searchParams.get('since');
    const sinceSeq =
      sinceParam !== null && !Number.isNaN(Number(sinceParam))
        ? Number(sinceParam)
        : 0;

    let replaying = true;
    const liveBuffer: WsBroadcastEvent[] = [];
    let lastSentSeq = sinceSeq;

    // Subscribe immediately to pubsub BEFORE reading DB so no live ball is lost during replay
    const channel = `match:${matchId}`;
    const unsubLive = this.pubsub.subscribe(channel, (payload) => {
      const event = payload as WsBroadcastEvent;
      if (replaying) {
        liveBuffer.push(event);
      }
    });

    try {
      const missedBalls = await this.storage.getBallsSince(matchId, sinceSeq);
      for (const ball of missedBalls) {
        if (ws.readyState !== WebSocket.OPEN) break;
        if (ball.seq > lastSentSeq) {
          const msg: WsBroadcastEvent = { type: 'ball', ...ball };
          ws.send(JSON.stringify(msg));
          lastSentSeq = ball.seq;
        }
      }

      // Flush buffered live events in order, deduplicating any ball seq already sent
      for (const event of liveBuffer) {
        if (ws.readyState !== WebSocket.OPEN) break;
        if (event.type === 'ball') {
          if (event.seq <= lastSentSeq) continue;
          lastSentSeq = event.seq;
        }
        ws.send(JSON.stringify(event));
      }
    } finally {
      replaying = false;
      unsubLive();
    }

    if (ws.readyState !== WebSocket.OPEN) return;

    // Register client for steady-state live fan-out
    this.ensureMatchSubscription(matchId);
    let set = this.clientsByMatch.get(matchId);
    if (!set) {
      set = new Set();
      this.clientsByMatch.set(matchId, set);
    }
    set.add(ws);

    ws.on('close', () => {
      const clients = this.clientsByMatch.get(matchId);
      if (clients) {
        clients.delete(ws);
      }
    });

    ws.on('error', () => {
      const clients = this.clientsByMatch.get(matchId);
      if (clients) {
        clients.delete(ws);
      }
    });
  }

  async broadcast(matchId: string, event: WsBroadcastEvent): Promise<void> {
    await this.pubsub.publish(`match:${matchId}`, event);
  }

  getClientCount(matchId?: string): number {
    if (matchId) {
      return this.clientsByMatch.get(matchId)?.size ?? 0;
    }
    let total = 0;
    for (const s of this.clientsByMatch.values()) total += s.size;
    return total;
  }

  close(): void {
    for (const unsub of this.matchUnsubscribes.values()) {
      unsub();
    }
    this.matchUnsubscribes.clear();
    this.clientsByMatch.clear();
    this.wss.close();
  }
}
