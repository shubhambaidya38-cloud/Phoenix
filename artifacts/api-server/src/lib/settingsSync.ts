import type { Request, Response } from "express";

export interface SettingsUpdateEvent {
  scope: "settings" | "notifications";
  key?: string;
  updatedAt: number;
}

const clients = new Set<Response>();

export function registerSettingsStreamClient(req: Request, res: Response): void {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  if (typeof (res as Response & { flushHeaders?: () => void }).flushHeaders === "function") {
    (res as Response & { flushHeaders: () => void }).flushHeaders();
  }

  clients.add(res);

  try {
    res.write(`event: connected\ndata: ${JSON.stringify({ updatedAt: Date.now() })}\n\n`);
  } catch {
    clients.delete(res);
    return;
  }

  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    try {
      res.write(`: keepalive ${Date.now()}\n\n`);
    } catch {
      cleanup();
    }
  }, 25_000);

  const cleanup = () => {
    clearInterval(heartbeat);
    clients.delete(res);
  };

  req.on("close", cleanup);
  req.on("error", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
}

export function broadcastSettingsUpdate(
  payload: Omit<SettingsUpdateEvent, "updatedAt"> & { updatedAt?: number },
): void {
  if (clients.size === 0) return;

  const eventData: SettingsUpdateEvent = {
    scope: payload.scope,
    ...(payload.key ? { key: payload.key } : {}),
    updatedAt: payload.updatedAt ?? Date.now(),
  };
  const frame = `event: settings-update\ndata: ${JSON.stringify(eventData)}\n\n`;

  for (const client of [...clients]) {
    if (client.writableEnded || client.destroyed) {
      clients.delete(client);
      continue;
    }
    try {
      client.write(frame);
    } catch {
      clients.delete(client);
    }
  }
}
