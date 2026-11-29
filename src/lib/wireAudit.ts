// Fetch wire-audit observer recording outbound URL, host, request byte length, and SHA-256 digest.

import { sha256HexSync } from './privacy.ts';

export type WireAuditEntry = {
  id: string;
  timestamp: string;
  url: string;
  host: string;
  method: string;
  requestBytes: number;
  payloadSha256: string | null;
  status: number | null;
  ok: boolean;
  error?: string;
};

let installed = false;
const listeners = new Set<(entry: WireAuditEntry) => void>();

export function subscribeWireAudit(cb: (entry: WireAuditEntry) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function installWireAudit(): void {
  if (installed || typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  installed = true;
  const origFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    let host = 'same-origin';
    try {
      host = new URL(rawUrl, window.location.href).host;
    } catch {
      host = 'unknown';
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let bodyText = '';
    if (typeof init?.body === 'string') {
      bodyText = init.body;
    } else if (init?.body instanceof Uint8Array) {
      bodyText = new TextDecoder().decode(init.body);
    }

    const requestBytes = bodyText ? new TextEncoder().encode(bodyText).length : 0;
    const payloadSha256 = bodyText ? sha256HexSync(bodyText) : null;
    const id = `${Date.now()}-${Math.random().toString(16).slice(2, 7)}`;
    const timestamp = new Date().toISOString();

    try {
      const response = await origFetch(input, init);
      const entry: WireAuditEntry = {
        id,
        timestamp,
        url: rawUrl,
        host,
        method,
        requestBytes,
        payloadSha256,
        status: response.status,
        ok: response.ok,
      };
      for (const cb of listeners) cb(entry);
      return response;
    } catch (err) {
      const entry: WireAuditEntry = {
        id,
        timestamp,
        url: rawUrl,
        host,
        method,
        requestBytes,
        payloadSha256,
        status: null,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      for (const cb of listeners) cb(entry);
      throw err;
    }
  };
}
