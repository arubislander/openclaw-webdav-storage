// WebDAV storage provider for OpenClaw storage locations.
// Zero-dependency: uses only Node standard lib (fetch + crypto for basic auth).
// Settings: url (absolute DAV root); username + password (SecretRef) for basic auth.
// Parent collections are created on demand (MKCOL) so PUTs never need pre-made dirs.

function validateKey(key) {
  if (Buffer.byteLength(key) > 512) throw new Error(`WebDAV key exceeds 512 bytes.`);
  for (const seg of key.split("/")) {
    if (!seg || seg === "." || seg === ".." || !/^[A-Za-z0-9._-]+$/.test(seg)) {
      throw new Error(`WebDAV key contains an invalid segment: ${JSON.stringify(seg)}`);
    }
  }
}

function parseSettings(raw) {
  if (!raw || typeof raw !== "object") throw new Error(`WebDAV settings must be an object.`);
  const allowed = new Set(["url", "username", "password", "prefix", "user"]);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) throw new Error(`WebDAV settings only accept url, username, user, password, and prefix.`);
  }
  if (typeof raw.url !== "string" || !/^https?:\/\//.test(raw.url)) {
    throw new Error(`WebDAV settings.url must be an absolute http(s) URL.`);
  }
  const base = raw.url.replace(/\/+$/, "");
  const user = raw.username ?? raw.user ?? "";
  if (user && !raw.password) throw new Error(`WebDAV settings.password (SecretRef) is required when username is set.`);
  if (!user && raw.password) throw new Error(`WebDAV settings.username is required when password is set.`);
  if (user && !/^https:/.test(raw.url)) {
    throw new Error(`Authenticated WebDAV requires an HTTPS url; plaintext HTTP would send credentials unencrypted. Unauthenticated (no username/password) plain http is still allowed for local servers.`);
  }
  const prefix = raw.prefix ?? "";
  if (prefix) validateKey(prefix);
  return { base, user, password: raw.password ?? undefined, prefix: prefix ? `${prefix}/` : "" };
}

function describeTarget(settings) {
  let s;
  try { s = parseSettings(settings); } catch { return; }
  return `${s.base}${s.prefix ? `/${s.prefix.replace(/\/$/, "")}` : ""}`;
}

function isAbortSignalLike(v) {
  return v !== null && v !== undefined && typeof v === "object" && "aborted" in v && typeof v.throwIfAborted === "function" || (typeof EventTarget !== "undefined" && v instanceof EventTarget);
}

function cleanFetchInit(init) {
  if (init && "signal" in init) {
    const sig = init.signal;
    if (sig === undefined || !isAbortSignalLike(sig)) {
      const { signal: _s, ...rest } = init;
      return rest;
    }
  }
  return init;
}

const cleanFetch = (url, init) => fetch(url, cleanFetchInit(init));

async function* toStream(body, sizeBytes, signal) {
  let written = 0;
  for await (const chunk of body) {
    signal?.throwIfAborted();
    written += chunk.byteLength;
    if (sizeBytes !== undefined && written > sizeBytes) {
      throw new Error(`WebDAV upload exceeds its declared size.`);
    }
    yield typeof chunk === "string" ? Buffer.from(chunk) : chunk;
  }
  if (sizeBytes !== undefined && written !== sizeBytes) {
    throw new Error(`WebDAV upload does not match its declared size.`);
  }
}

async function readBody(response, signal) {
  signal?.throwIfAborted();
  if (!response.body) return undefined;
  return (async function* () {
    const reader = response.body.getReader();
    try {
      for (;;) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        yield value;
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  })();
}

function parsePropfindMultistatus(xmlText) {
  const out = [];
  const re = /<(?:[a-z0-9]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?response>/gi;
  let m;
  while ((m = re.exec(xmlText))) {
    const item = m[1];
    const href = /<(?:[a-z0-9]+:)?href\b[^>]*>([^<]*)<\/(?:[a-z0-9]+:)?href/i.exec(item)?.[1];
    if (!href) continue;
    const sizeM = /<(?:[a-z0-9]+:)?getcontentlength\b[^>]*>(\d+)<\/(?:[a-z0-9]+:)?getcontentlength/i.exec(item);
    const dateM = /<(?:[a-z0-9]+:)?getlastmodified\b[^>]*>([^<]*)<\/(?:[a-z0-9]+:)?getlastmodified/i.exec(item)?.[1];
    out.push({
      href: decodeURIComponent(href),
      isDirectory: /<(?:[a-z0-9]+:)?collection\b/i.test(item),
      sizeBytes: sizeM ? Number(sizeM[1]) : 0,
      modifiedAt: dateM ? Date.parse(dateM) || undefined : undefined,
    });
  }
  return out;
}

async function openBackend({ locationName, settings, signal, resolveSecret }) {
  const s = parseSettings(settings);
  let authHeader;
  if (s.user) {
    const pass = await resolveSecret(s.password);
    if (!pass) throw new Error(`WebDAV password SecretRef resolved empty; check its secret provider.`);
    authHeader = `Basic ${Buffer.from(`${s.user}:${pass}`).toString("base64")}`;
  }
  const headers = () => ({ ...(authHeader ? { Authorization: authHeader } : {}) });
  const makeSignal = (sig) => (isAbortSignalLike(sig) ? { signal: sig } : {});
  const keyURL = (key) => `${s.base}/${encodeURI([s.prefix, key].filter(Boolean).join("/"))}`;
  const origin = new URL(s.base).origin;
  const rootPath = new URL(s.base).pathname.replace(/\/+$/, "");

  async function ensureCollection(fullKeyPath) {
    const url = new URL(keyURL(fullKeyPath));
    const segs = decodeURIComponent(url.pathname).split("/").filter(Boolean);
    const rootSegs = rootPath.split("/").filter(Boolean);
    let acc = `${origin}${rootPath}`;
    for (let i = rootSegs.length; i < segs.length - 1; i++) {
      acc += `/${segs[i]}`;
      try {
        const res = await cleanFetch(`${acc}/`, { method: "MKCOL", headers: headers(), ...makeSignal(signal) });
        await res.arrayBuffer?.().catch(() => {});
        // 201 created; 405 already exists — both fine. Other statuses: the PUT will surface them.
      } catch {}
    }
  }

  return {
    displayTarget: describeTarget(settings),

    async probe(pSignal) {
      const sig = pSignal && typeof pSignal === "object" && "aborted" in pSignal ? pSignal : signal;
      const res = await cleanFetch(`${s.base}/`, { method: "PROPFIND", headers: { ...headers(), Depth: "0" }, ...makeSignal(sig) });
      await res.arrayBuffer?.().catch(() => {});
      if (!statusOK(res.status)) throw new Error(`WebDAV PROPFIND failed: ${res.status}`);
      return {};
    },

    async putObject(key, body, opts = {}) {
      signal = opts.signal ?? signal;
      validateKey(key);
      // Buffer small bodies client-side: streamed chunks + Content-Length confuse
      // some DAV servers (Sabre/Nextcloud answers 408 on streamed PUTs).
      const MAX_BUFFERED = 32 * 1024 * 1024;
      let buffered;
      if (opts.sizeBytes !== undefined && opts.sizeBytes <= MAX_BUFFERED) {
        const parts = [];
        let total = 0;
        for await (const chunk of body) {
          signal?.throwIfAborted();
          parts.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          total += chunk.byteLength;
          if (total > opts.sizeBytes) throw new Error(`WebDAV upload exceeds its declared size.`);
        }
        if (total !== opts.sizeBytes) throw new Error(`WebDAV upload does not match its declared size.`);
        buffered = Buffer.concat(parts);
      }
      await ensureCollection(key);
      const res = await cleanFetch(keyURL(key), {
        method: "PUT",
        headers: { ...headers(), ...(opts.sizeBytes !== undefined ? { "Content-Length": String(opts.sizeBytes) } : {}) },
        ...(buffered ? {} : { duplex: "half" }),
        body: buffered ?? toStream(body, opts.sizeBytes, signal),
        ...makeSignal(signal),
      });
      await res.arrayBuffer?.().catch(() => {});
      if (!statusOK(res.status)) throw new Error(`WebDAV PUT ${key} failed: ${res.status}`);
      return { sizeBytes: opts.sizeBytes };
    },

    async getObject(key, opts = {}) {
      signal = opts.signal ?? signal;
      validateKey(key);
      const res = await cleanFetch(keyURL(key), { method: "GET", headers: headers(), ...makeSignal(signal) });
      if (res.status === 404) return undefined;
      if (!statusOK(res.status)) throw new Error(`WebDAV GET ${key} failed: ${res.status}`);
      return readBody(res, signal);
    },

    async statObject(key, opts = {}) {
      signal = opts.signal ?? signal;
      validateKey(key);
      const res = await cleanFetch(keyURL(key), { method: "HEAD", headers: headers(), ...makeSignal(signal) });
      await res.arrayBuffer?.().catch(() => {});
      if (res.status === 404) return undefined;
      if (!statusOK(res.status)) throw new Error(`WebDAV HEAD ${key} failed: ${res.status}`);
      const len = res.headers.get("content-length");
      const lm = res.headers.get("last-modified");
      return { key, sizeBytes: len !== null ? Number(len) : 0, modifiedAt: lm ? Date.parse(lm) || undefined : undefined };
    },

    async *listObjects(keyPrefix, opts = {}) {
      signal = opts.signal ?? signal;
      if (keyPrefix) validateKey(keyPrefix.replace(/\/+$/, ""));
      const res = await cleanFetch(keyURL(keyPrefix), { method: "PROPFIND", headers: { ...headers(), Depth: "infinity" }, ...makeSignal(signal) });
      if (res.status === 404) return;
      if (!statusOK(res.status)) throw new Error(`WebDAV PROPFIND (list) failed: ${res.status}`);
      const xml = await res.text();
      for (const it of parsePropfindMultistatus(xml)) {
        if (it.isDirectory) continue;
        const abs = /^https?:\/\//.test(it.href) ? it.href : new URL(it.href, `${origin}/`).href;
        const u = new URL(abs);
        let rel = decodeURIComponent(u.pathname);
        if (!rel.startsWith(`${rootPath}/`)) continue;
        rel = rel.slice(rootPath.length + 1);
        if (s.prefix && !rel.startsWith(s.prefix)) continue;
        const key = s.prefix ? rel.slice(s.prefix.length) : rel;
        if (!key) continue;
        if (keyPrefix && !key.startsWith(keyPrefix)) continue;
        validateKey(key);
        yield { key, sizeBytes: it.sizeBytes, modifiedAt: it.modifiedAt };
      }
    },

    async deleteObject(key, opts = {}) {
      signal = opts.signal ?? signal;
      validateKey(key);
      const res = await cleanFetch(keyURL(key), { method: "DELETE", headers: headers(), ...makeSignal(signal) });
      await res.arrayBuffer?.().catch(() => {});
      if (res.status !== 404 && !statusOK(res.status)) throw new Error(`WebDAV DELETE ${key} failed: ${res.status}`);
    },

    async close() {},
  };
}

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

export default definePluginEntry({
  id: "webdav-storage",
  name: "WebDAV Storage",
  description: "WebDAV storage provider for named OpenClaw storage locations (Nextcloud or any DAV server).",
  register(registry) {
    registry.registerStorageProvider({
      id: "webdav",
      label: "WebDAV / Nextcloud",
      validateSettings(settings) {
        try {
          parseSettings(settings);
          return;
        } catch (e) {
          return e instanceof Error ? e.message : `WebDAV settings could not be read; check the location configuration.`;
        }
      },
      describeTarget,
      async open({ locationName, settings, signal, resolveSecret }) {
        return await openBackend({ locationName, settings, signal, resolveSecret });
      },
    });
  },
});

function statusOK(n) { return n >= 200 && n < 300; }
