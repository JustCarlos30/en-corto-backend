// Fakes en memoria de los puertos de la API v1, solo para pruebas. Imitan el
// contrato (rotación con revocación de familia, cursor creciente), no Mongo.
import { randomUUID } from "node:crypto";
import type { AppEvent, AppSession, ChatMessage } from "@encorto/domain";
import type { AppChatQueue, AppChatTask } from "../ports/app-chat-queue.js";
import { appChatTaskId } from "../ports/app-chat-queue.js";
import type {
  AppSessionAccess,
  AppSessionStore,
} from "../ports/app-session-store.js";
import {
  type ChatHistoryStore,
  InvalidChatCursor,
} from "../ports/chat-history-store.js";
import type { EventOutbox } from "../ports/event-outbox.js";

type Row = AppSession & {
  accessHash: string;
  refreshHash: string;
  usedRefresh: string[];
};

export function memoryAppSessions(): AppSessionStore & { rows: Row[] } {
  const rows: Row[] = [];
  const view = (r: Row): AppSessionAccess => ({
    id: r.id,
    operatorId: r.operatorId,
    phone: r.phone,
    scope: r.scope,
  });
  const revokeFamily = (familyId: string, now: Date) => {
    for (const r of rows)
      if (r.familyId === familyId) r.revokedAt ??= now.toISOString();
  };
  return {
    rows,
    async open(s) {
      const id = randomUUID();
      rows.push({
        id,
        familyId: id,
        operatorId: s.operatorId,
        phone: s.phone,
        scope: s.scope,
        ...(s.label ? { label: s.label } : {}),
        createdAt: s.now.toISOString(),
        lastUsedAt: s.now.toISOString(),
        accessExpiresAt: s.accessExpiresAt.toISOString(),
        refreshExpiresAt: s.refreshExpiresAt.toISOString(),
        accessHash: s.accessHash,
        refreshHash: s.refreshHash,
        usedRefresh: [],
      });
      return id;
    },
    async access(hash, now) {
      const r = rows.find((x) => x.accessHash === hash);
      return r && !r.revokedAt && new Date(r.accessExpiresAt) > now
        ? view(r)
        : null;
    },
    async rotate(hash, next, now) {
      const reused = rows.find((x) => x.usedRefresh.includes(hash));
      if (reused) {
        revokeFamily(reused.familyId, now);
        return { status: "reused" };
      }
      const r = rows.find((x) => x.refreshHash === hash);
      if (!r || r.revokedAt || new Date(r.refreshExpiresAt) <= now)
        return { status: "invalid" };
      r.usedRefresh.push(hash);
      r.refreshHash = next.refreshHash;
      r.accessHash = next.accessHash;
      r.accessExpiresAt = next.accessExpiresAt.toISOString();
      r.refreshExpiresAt = next.refreshExpiresAt.toISOString();
      r.lastUsedAt = now.toISOString();
      return { status: "rotated", session: view(r) };
    },
    async list(operatorId, now) {
      return rows
        .filter(
          (r) =>
            r.operatorId === operatorId &&
            !r.revokedAt &&
            new Date(r.refreshExpiresAt) > now,
        )
        .map(({ accessHash, refreshHash, usedRefresh, ...s }) => s)
        .reverse();
    },
    async revoke(sessionId, operatorId, now) {
      const r = rows.find(
        (x) => x.id === sessionId && x.operatorId === operatorId,
      );
      if (!r || r.revokedAt) return "none";
      revokeFamily(r.familyId, now);
      return "revoked";
    },
    async promote(operatorId) {
      for (const r of rows)
        if (r.operatorId === operatorId && r.scope === "signup")
          r.scope = "operator";
    },
  };
}

export function memoryEventOutbox(): EventOutbox & { events: AppEvent[] } {
  const events: AppEvent[] = [];
  const pushed = new Set<string>();
  const cursorOf = (n: number) => String(n).padStart(12, "0");
  return {
    events,
    async publish(event, now) {
      const saved = {
        ...event,
        id: cursorOf(events.length + 1),
        at: now.toISOString(),
      } as AppEvent;
      events.push(saved);
      return saved;
    },
    async since(businessId, operatorId, cursor, limit) {
      const last = cursorOf(events.length);
      if (cursor === null) return { events: [], cursor: last };
      const page = events
        .filter(
          (e) =>
            e.id > cursor &&
            e.businessId === businessId &&
            (e.operatorId === undefined || e.operatorId === operatorId),
        )
        .slice(0, limit);
      return { events: page, cursor: page.at(-1)?.id ?? cursor };
    },
    async tail(cursor, limit) {
      if (cursor === null)
        return { events: [], cursor: cursorOf(events.length) };
      const page = events.filter((e) => e.id > cursor).slice(0, limit);
      return { events: page, cursor: page.at(-1)?.id ?? cursor };
    },
    async claimForPush(_now, limit) {
      const page = events.filter((e) => !pushed.has(e.id)).slice(0, limit);
      for (const e of page) pushed.add(e.id);
      return page;
    },
  };
}

export function memoryChatHistory(): ChatHistoryStore & {
  messages: ChatMessage[];
} {
  const messages: ChatMessage[] = [];
  const clients = new Map<string, string>();
  const append: ChatHistoryStore["append"] = async (message) => {
    const saved = {
      ...message,
      id: String(messages.length + 1).padStart(12, "0"),
    };
    messages.push(saved);
    return saved;
  };
  return {
    messages,
    append,
    async appendOnce(message, clientId, now) {
      const key = JSON.stringify([
        message.businessId,
        message.operatorId,
        clientId,
      ]);
      const found = messages.find((m) => m.id === clients.get(key));
      if (found) return { message: found, created: false };
      const saved = await append(message, now);
      clients.set(key, saved.id);
      return { message: saved, created: true };
    },
    async setStatus(businessId, id, status) {
      const found = messages.find(
        (m) => m.id === id && m.businessId === businessId,
      );
      if (found) found.status = status;
    },
    async page(businessId, operatorId, { before, limit }) {
      if (before !== undefined && !/^\d{12}$/.test(before))
        throw new InvalidChatCursor();
      const mine = messages
        .filter(
          (m) =>
            m.businessId === businessId &&
            m.operatorId === operatorId &&
            (before === undefined || m.id < before),
        )
        .reverse();
      const page = mine.slice(0, limit);
      return {
        messages: page,
        next: mine.length > limit ? (page.at(-1)?.id ?? null) : null,
      };
    },
  };
}

export function memoryAppChatQueue(): AppChatQueue & {
  tasks: (AppChatTask & { status: string })[];
} {
  const tasks: (AppChatTask & { status: string })[] = [];
  return {
    tasks,
    async enqueue(task) {
      const id = appChatTaskId(task.historyId);
      if (tasks.some((t) => t.id === id)) return "duplicate";
      tasks.push({ ...task, id, status: "queued" });
      return "queued";
    },
    async claim() {
      const next = tasks.find((t) => t.status === "queued");
      if (!next) return null;
      next.status = "processing";
      const { status: _, ...task } = next;
      return task;
    },
    async finish(id, status) {
      const found = tasks.find((t) => t.id === id && t.status === "processing");
      if (found) found.status = status;
    },
  };
}
