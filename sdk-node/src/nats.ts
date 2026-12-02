// Copyright 2026 The Sokel Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * The NATS transport: the plugin **dials out** to the broker (no inbound port, no public IP, no
 * firewall hole).
 *
 * The flow matches the Go and Python SDKs step for step (protocol §1-§7): discover, connect,
 * register (reporting the contract), subscribe (as a queue group), renew by heartbeat, dispatch
 * calls, shut down gracefully. Event-source plugins additionally run a per-credential supervisor.
 */

import { connect, headers as natsHeaders } from "nats";
import type { Msg, NatsConnection } from "nats";
import { hostname } from "node:os";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";

import { OP_WEBHOOK } from "./contract.js";
import { env } from "./env.js";
import { brokerNetwork, internalBrokerURL } from "./broker-network.js";
import type { BrokerNetwork } from "./broker-network.js";
import { CredEntry, SourceCtx, SourceSupervisor, desiredSourceCreds } from "./events.js";
import type { Plugin } from "./plugin.js";
import { SDKTooOld, checkProtocol } from "./protocol.js";
import { NoTransport, errorFields } from "./errors.js";
import type { FileRuntime, Frame, SokelFile } from "./runtime.js";
import { fetchPayload, payloadGroup, publishPayload } from "./payload.js";
import { sendDirectUpload } from "./direct-upload.js";
import type { UploadGrant } from "./direct-upload.js";

/** Replicas of a group share one queue: each call goes to exactly one of them. */
export const QUEUE_GROUP = "sokel-workers";
/** Replies and stream frames report which replica answered. */
export const INSTANCE_HEADER = "Sokel-Instance";
/** 1 MiB. Bytes never ride the operation reply (max_payload); they go through the chunk channel. */
const FILE_CHUNK = 1 << 20;
const HEARTBEAT_MS = 20_000;
const RETRY_MS = 8_000;
const REQUEST_TIMEOUT_MS = 8_000;
const FILE_TIMEOUT_MS = 30_000;

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Exchange references over NATS, with chunked transfer when direct upload is unavailable. */
export class NatsFiles implements FileRuntime {
  /** `ticket`: the call's ticket. The platform signs one per call naming the workspace it belongs to,
   * and a file moved while handling that call sends it back -- so a replica serving the whole
   * platform files its output under the calling workspace and reads only that workspace's files. */
  constructor(
    private readonly nc: NatsConnection, private readonly token: string,
    private readonly ticket = "", private readonly directUpload = false,
  ) {}

  /** A copy bound to one call's ticket (empty outside a call, where the platform falls back). */
  withTicket(ticket: string): NatsFiles {
    return new NatsFiles(this.nc, this.token, ticket ?? "", this.directUpload);
  }

  async fetch(f: SokelFile): Promise<Uint8Array> {
    const id = f.id || (f.url ? f.url.split("/").pop()! : "");
    if (!id) throw new Error("the file reference has neither id nor url");
    const chunks: Buffer[] = [];
    for (let seq = 0; ; seq++) {
      const resp = await this.nc.request(
        "sokel.file.get",
        enc.encode(JSON.stringify({ token: this.token, id, seq, ticket: this.ticket })),
        { timeout: FILE_TIMEOUT_MS },
      );
      const r = JSON.parse(dec.decode(resp.data)) as { error?: string; data?: string; last?: boolean };
      if (r.error) throw new Error(r.error);
      chunks.push(Buffer.from(r.data ?? "", "base64"));
      if (r.last) return Buffer.concat(chunks);
    }
  }

  /** Whole bytes. Delegates to storeStream: the chunking protocol should have one implementation. */
  async store(name: string, mime: string, data: Uint8Array): Promise<SokelFile> {
    return this.storeStream(name, mime, (async function* () { yield data; })(), data.length);
  }

  /** **Stream while reading**; memory stays at one chunk. The platform already writes into blob
   * storage chunk by chunk. */
  async storeStream(name: string, mime: string, src: AsyncIterable<Uint8Array>, size = 0): Promise<SokelFile> {
    if (this.directUpload && size > 0) {
      const grant = await this.uploadMetadata<UploadGrant>({ action: "prepare", name, mime, size });
      if (grant.direct) {
        await sendDirectUpload(grant, src, size);
        const { file } = await this.uploadMetadata<{ file?: SokelFile }>({
          action: "complete", upload_id: grant.uploadId,
        });
        if (!file) throw new Error("the platform returned no file reference");
        return file;
      }
    }
    let uploadId = "";
    let seq = 0;
    let pending = Buffer.alloc(0);
    // Fill a whole chunk before sending: the source decides its own slice size (a fs stream gives
    // 64KB by default), and forwarding those as-is would multiply the round trips more than tenfold.
    for await (const part of src) {
      pending = Buffer.concat([pending, part]);
      while (pending.length >= FILE_CHUNK) {
        const chunk = pending.subarray(0, FILE_CHUNK);
        pending = pending.subarray(FILE_CHUNK);
        const reply = await this.putChunk(name, mime, uploadId, seq, false, chunk);
        if (reply.uploadId) uploadId = reply.uploadId;
        seq++;
      }
    }
    const { file } = await this.putChunk(name, mime, uploadId, seq, true, pending);
    if (!file) throw new Error("the platform returned no file reference");
    return file;
  }

  private async uploadMetadata<T>(frame: Record<string, unknown>): Promise<T> {
    const result = await this.nc.request(
      "sokel.file.put",
      enc.encode(JSON.stringify({ ...frame, token: this.token, ticket: this.ticket })),
      { timeout: FILE_TIMEOUT_MS },
    );
    const reply = JSON.parse(dec.decode(result.data)) as T & { error?: string };
    if (reply.error) throw new Error(reply.error);
    return reply;
  }

  private async putChunk(
    name: string, mime: string, uploadId: string, seq: number, last: boolean, chunk: Buffer,
  ): Promise<{ uploadId?: string; file?: SokelFile }> {
    {
      {
      const resp = await this.nc.request(
        "sokel.file.put",
        enc.encode(
          JSON.stringify({
            token: this.token,
            upload_id: uploadId,
            name,
            mime,
            seq,
            last,
            data: chunk.toString("base64"),
            ticket: this.ticket,
          }),
        ),
        { timeout: FILE_TIMEOUT_MS },
      );
      const r = JSON.parse(dec.decode(resp.data)) as { error?: string; upload_id?: string; file?: SokelFile };
      if (r.error) throw new Error(r.error);
      return { uploadId: r.upload_id, file: r.file };
      }
    }
  }
}

export class NatsTransport {
  async run(p: Plugin): Promise<void> {
    const network = brokerNetwork();
    const acc = await discover(p.endpoint, p.token, network);
    checkProtocol(acc);
    // The broker authorizes per access group: connect with this group's own credentials, handed
    // out by the platform. The legacy shared token remains only as a fallback for endpoints that
    // skipped discovery (a literal nats:// URL).
    const legacyToken = env("NATS_TOKEN") || p.token;
    // Trusting the broker's certificate: the CA the platform shipped with the credentials wins
    // (nothing to configure); SOKEL_NATS_CA (a local file) is the pinned-by-hand alternative.
    // A broker reachable only by IP cannot get a publicly trusted certificate, so self-signed is
    // the norm there.
    const caFile = env("NATS_CA");
    const nc = await connectForever({
      servers: [acc.url],
      name: p.name,
      ...(acc.user ? { user: acc.user, pass: acc.pass } : legacyToken ? { token: legacyToken } : {}),
      // This group's own reply-subject prefix: the broker only lets the group subscribe under it,
      // since the global _INBOX.> let any group read every other group's replies. An older platform
      // sends none and still grants _INBOX.>, so keep the default then.
      ...(acc.inbox_prefix ? { inboxPrefix: acc.inbox_prefix } : {}),
      maxReconnectAttempts: -1, // reconnect forever; subscriptions restore themselves
      reconnectTimeWait: 2_000,
      waitOnFirstConnect: true, // wait for a broker that is not up yet instead of exiting
      ...(acc.ca ? { tls: { ca: acc.ca } } : caFile ? { tls: { caFile } } : {}),
    }, network);

    const host = hostname();
    const instanceId = stableInstanceId(p.token);
    const startedAt = new Date().toISOString();
    const files = new NatsFiles(nc, p.token, "", acc.file_direct_upload === true);
    let notifySubject = "";
    const largeSubjects = new Set<string>();

    const register = async (): Promise<{ subject: string; name: string; creds: CredEntry[] }> => {
      const body = p.registerPayload(instanceId, host, startedAt);
      const resp = await nc.request("sokel.register", enc.encode(JSON.stringify(body)), {
        timeout: REQUEST_TIMEOUT_MS,
      });
      const reg = JSON.parse(dec.decode(resp.data)) as {
        ok?: boolean;
        name?: string;
        subject?: string;
        notify_subject?: string;
        error?: string;
        code?: string;
        credentials?: Array<{ id?: string; fields?: Record<string, string> }>;
        credential?: Record<string, string>;
        credential_id?: string;
        payload_protocol?: number;
      };
      if (reg.code === "sdk_too_old") throw new SDKTooOld(reg.error ?? "the platform requires a newer plugin SDK");
      if (!reg.ok || !reg.subject) throw new Error(`registration refused: ${reg.error ?? "the platform returned no subject"}`);
      // Only subscribe after the platform has granted the group its payload permissions.
      if (reg.payload_protocol === 1 && !largeSubjects.has(reg.subject)) {
        const largeSub = nc.subscribe(`${reg.subject}.large`, { queue: QUEUE_GROUP });
        largeSubjects.add(reg.subject);
        void (async () => {
          for await (const msg of largeSub) {
            void this.dispatch(p, nc, msg, files, instanceId).catch((e) => console.warn(`[sokel] dispatch failed: ${errText(e)}`));
          }
        })();
      }
      if (reg.notify_subject) notifySubject = reg.notify_subject;
      let creds = (reg.credentials ?? []).map((c) => new CredEntry(c.id ?? "", c.fields ?? {}));
      // An older platform only sends the singular form; fold it into a one-element set.
      if (creds.length === 0 && (reg.credential_id || reg.credential)) {
        creds = [new CredEntry(reg.credential_id ?? "", reg.credential ?? {})];
      }
      return { subject: reg.subject, name: reg.name || p.name, creds };
    };

    // A failed first registration is not fatal (broker or platform may still be starting): retry at
    // a fixed interval until it succeeds.
    let first: Awaited<ReturnType<typeof register>>;
    for (;;) {
      try {
        first = await register();
        break;
      } catch (e) {
        if (e instanceof SDKTooOld) throw e; // waiting does not fix this; say so and stop
        console.warn(`[sokel] registration failed (${errText(e)}), retrying in ${RETRY_MS / 1000}s…`);
        await sleep(RETRY_MS);
      }
    }

    const sub = nc.subscribe(first.subject, { queue: QUEUE_GROUP });
    void (async () => {
      for await (const msg of sub) {
        void this.dispatch(p, nc, msg, files, instanceId).catch((e) => console.warn(`[sokel] dispatch failed: ${errText(e)}`));
      }
    })();
    console.log(
      `[sokel] connected: plugin "${first.name}" ready, replica ${instanceId} listening on ${first.subject}`,
    );

    let supervisor: SourceSupervisor | undefined;
    if (p.sources.length > 0) {
      supervisor = makeSupervisor(p, nc, files);
      supervisor.reconcile(desiredSourceCreds(first.creds));
      if (notifySubject) {
        // Credential-change notifications use a plain subscription (not a queue group): every
        // replica in the group must hear it, since any assignment may have changed.
        const debounced = debounce(300, async () => {
          try {
            const { creds } = await register();
            supervisor!.reconcile(desiredSourceCreds(creds));
          } catch (e) {
            console.warn(`[sokel] re-register after a credential change failed: ${errText(e)}`);
          }
        });
        const notifySub = nc.subscribe(notifySubject);
        void (async () => {
          for await (const _ of notifySub) debounced();
        })();
      }
    }

    // The heartbeat keeps the replica online. On SIGINT/SIGTERM (docker stop, Ctrl-C) it shuts down
    // gracefully: tell the platform to mark this replica offline right away (seconds), instead of
    // waiting for the heartbeat sweep (45s+).
    await new Promise<void>((resolve) => {
      const timer = setInterval(async () => {
        const heartbeatStarted = Date.now();
        try {
          const { creds } = await register();
          // Reconcile against the latest assignment each tick: shard moves, credentials added or
          // removed, fields refreshed.
          supervisor?.reconcile(desiredSourceCreds(creds));
        } catch (e) {
          console.warn(`[sokel] heartbeat renewal failed: ${errText(e)} (elapsed=${Date.now() - heartbeatStarted}ms)`);
        }
      }, HEARTBEAT_MS);
      const bye = (sig: string) => {
        clearInterval(timer);
        supervisor?.stopAll();
        nc.publish("sokel.unregister", enc.encode(JSON.stringify({ token: p.token, instance_id: instanceId })));
        void nc
          .flush() // make sure the goodbye lands before the connection drops
          .then(() => nc.drain())
          .catch(() => undefined)
          .then(() => {
            console.log(`[sokel] got ${sig}, told the platform we are going offline, exiting`);
            resolve();
          });
      };
      process.once("SIGINT", () => bye("SIGINT"));
      process.once("SIGTERM", () => bye("SIGTERM"));
    });
  }

  private async dispatch(
    p: Plugin,
    nc: NatsConnection,
    msg: Msg,
    files: NatsFiles,
    instanceId: string,
  ): Promise<void> {
    if (!msg.reply) return;
    const received = Date.now();
    const group = payloadGroup(msg.subject);
    let call: Record<string, any>;
    try {
      const data = msg.subject.endsWith(".large") ? await fetchPayload(nc, group, msg.data) : msg.data;
      call = JSON.parse(dec.decode(data));
      if (!call || typeof call !== "object" || Array.isArray(call)) throw new Error("could not parse the call frame");
    } catch (e) {
      nc.publish(msg.reply, enc.encode(JSON.stringify({ error: errText(e), ...errorFields(e) })));
      return;
    }
    const requestedMs = Number(call.deadline_ms ?? 0);
    const deadline = requestedMs > 0 ? received + requestedMs : undefined;
    if (deadline !== undefined && deadline <= Date.now()) {
      nc.publish(msg.reply, enc.encode(JSON.stringify({ error: "the call deadline elapsed while receiving its payload", code: "retryable", retryable: true })));
      return;
    }
    if (deadline !== undefined) call.deadline_ms = Math.max(1, deadline - Date.now());
    const sendBytes = (data: Uint8Array, headers?: ReturnType<typeof natsHeaders>) =>
      publishPayload(nc, group, msg.reply!, data, call.payload_protocol === 1, headers, deadline);
    const send = (value: unknown, headers?: ReturnType<typeof natsHeaders>) =>
      sendBytes(enc.encode(JSON.stringify(value)), headers);
    const op = (call.operation as string) ?? "";
    const tag = traceTag(call.trace ?? {});
    files = files.withTicket((call.file_ticket as string) ?? ""); // this call's ticket rides on every file transfer

    // The platform-relayed webhook frame is intercepted before dispatch. An older SDK without this
    // branch falls through to "unknown operation", which the platform translates into "the plugin
    // registered no webhook handler".
    if (op === OP_WEBHOOK) {
      console.log(`[sokel] ← webhook inbound${tag}`);
      const sctx = new SourceCtx({
        token: p.token,
        publish: (subject, data) => nc.publish(subject, data),
        validEvents: p.contract.eventIds(),
        credential: call.credential,
        credentialId: call.credential_id ?? "",
        sourceId: "webhook",
        files,
      });
      try {
        await send(await p.handleWebhook(sctx, call.input ?? {}));
      } catch (e) {
        await send({ error: errText(e), ...errorFields(e) });
      }
      return;
    }

    const h = natsHeaders();
    h.set(INSTANCE_HEADER, instanceId);
    const started = Date.now();
    console.log(`[sokel] ← ${op} started${tag}`);

    if (p.contract.isStream(op)) {
      // Streaming: publish frame by frame to the reply subject; the end frame is mandatory.
      // Emitter is synchronous. Chain asynchronous transfers to preserve frame order, including
      // waiting for the final chunk before publishing the next frame or the mandatory end.
      let pending = Promise.resolve();
      let transferError: unknown;
      let accepting = true;
      const publishFrame = (f: Frame) => {
        if (!accepting) return;
        const bytes = enc.encode(JSON.stringify(f));
        pending = pending.then(async () => {
          if (!transferError) await sendBytes(bytes, h);
        }).catch((e) => { transferError ??= e; });
      };
      try {
        await p.dispatch(call, publishFrame, files);
        accepting = false;
        await pending;
        if (transferError) throw transferError;
        console.log(`[sokel] ✓ ${op} done (${Date.now() - started}ms)${tag}`);
      } catch (e) {
        accepting = false;
        await pending;
        console.warn(`[sokel] ✗ ${op} failed (${Date.now() - started}ms)${tag}: ${errText(e)}`);
        await send({ kind: "error", text: errText(e), ...errorFields(e) }, h);
      }
      await send({ kind: "end" }, h);
      return;
    }

    try {
      const vars = await p.dispatchBuffered(call, files);
      console.log(`[sokel] ✓ ${op} done (${Date.now() - started}ms)${tag}`);
      await send(vars, h);
    } catch (e) {
      console.warn(`[sokel] ✗ ${op} failed (${Date.now() - started}ms)${tag}: ${errText(e)}`);
      await send({ error: errText(e), ...errorFields(e) }, h);
    }
  }
}

/** One source instance per credential: its ctx is bound to that credential, and trigger carries the
 * credential_id back automatically. */
function makeSupervisor(p: Plugin, nc: NatsConnection, files: NatsFiles): SourceSupervisor {
  return new SourceSupervisor((cred) => {
    const ctxs: SourceCtx[] = [];
    for (const src of p.sources) {
      const sctx = new SourceCtx({
        token: p.token,
        publish: (subject, data) => nc.publish(subject, data),
        validEvents: p.contract.eventIds(),
        credential: cred.fields,
        credentialId: cred.id,
        sourceId: src.id,
        board: p.board,
        files,
      });
      ctxs.push(sctx);
      console.log(`[sokel] event source "${src.id}" started (credential=${cred.id || "(none)"})`);
      p.board.set(src.id, cred.id, "running");
      void src
        .fn(sctx)
        .then(() => {
          if (!sctx.stopped) p.board.setIfRunning(src.id, cred.id, "exited");
        })
        .catch((e) => {
          if (sctx.stopped) return; // stopped by reconcile: stop() already removed the state
          console.warn(`[sokel] event source "${src.id}" exited (credential=${cred.id || "(none)"}): ${errText(e)}`);
          p.board.set(src.id, cred.id, "error", errText(e));
        });
    }
    return () => {
      // JS has no task cancellation: by convention the source loop watches ctx.stopped and exits
      // (a long poll notices on its next tick).
      for (const c of ctxs) c.stopped = true;
      p.board.removeCred(cred.id);
    };
  });
}

/**
 * A single https endpoint becomes the real transport address via the platform's /connect-info.
 * A literal nats:// or tls:// URL skips discovery (local development, offline setups).
 */
export interface Access {
  url: string;
  /** Optional private address of the same broker, selected only with SOKEL_BROKER_NETWORK=internal. */
  internal_url?: string;
  user?: string;
  pass?: string;
  subject?: string;
  /** Broker CA in PEM, shipped by the platform when the certificate is outside the system trust store. */
  ca?: string;
  /** This group's own reply-subject prefix (_INBOX_G.<group>); empty from an older platform. */
  inbox_prefix?: string;
  /** The oldest wire protocol the platform accepts; absent from an older platform. */
  min_protocol?: number;
  /** Metadata-only upload phases supported by this platform. */
  file_direct_upload?: boolean;
}

const discoveryRedirectStatuses = new Set([301, 302, 303, 307, 308]);

async function fetchDiscovery(initialURL: string, token: string): Promise<Response> {
  let url = new URL(initialURL);
  const origin = url.origin;
  const protocol = url.protocol;
  const headers = { Authorization: `Bearer ${token}` };
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url.href, { headers, redirect: "manual" });
    const location = response.headers.get("location");
    if (!discoveryRedirectStatuses.has(response.status) || location === null) return response;
    await response.body?.cancel().catch(() => {});
    if (redirects >= 20) throw new Error("discovery exceeded 20 redirects");
    const next = new URL(location, url);
    if (next.protocol !== protocol || next.origin !== origin || next.username || next.password) {
      throw new Error("platform redirects must stay on the same origin and omit URL credentials");
    }
    url = next;
  }
}

export async function discover(endpoint: string, token: string, network: BrokerNetwork = brokerNetwork()): Promise<Access> {
  const ep = (endpoint ?? "").trim();
  if (ep.startsWith("nats://") || ep.startsWith("tls://")) {
    if (network === "internal") throw new Error("internal broker selection requires a platform HTTP endpoint with nats.internal_url discovery");
    return { url: ep };
  }
  if (!ep.startsWith("http://") && !ep.startsWith("https://")) {
    throw new Error(`invalid endpoint "${endpoint}": expected a platform URL (https://…) or nats://`);
  }
  const url = ep.replace(/\/+$/, "") + "/api/v1/connect-info";
  const resp = await fetchDiscovery(url, token);
  if (!resp.ok) throw new Error(`discovery failed at ${url}: HTTP ${resp.status}`);
  const info = (await resp.json()) as { transports?: Record<string, string>; nats?: Access };
  if (network === "internal") return { ...info.nats, url: internalBrokerURL(info.nats?.internal_url) };
  if (info.nats?.url) return info.nats;
  const target = info.transports?.nats;
  if (!target) throw new NoTransport("the platform offers no transport (connect-info.transports is empty)");
  return { url: target };
}

/**
 * A stable replica identity, reused across restarts. Without it every restart leaves the platform
 * holding another ghost row that stays offline forever.
 * In order: 1) SOKEL_INSTANCE_ID; 2) a file in the working directory named after the token's
 * fingerprint; 3) if writing that file fails, host-pid.
 */
export function stableInstanceId(token: string): string {
  const explicit = env("INSTANCE_ID");
  if (explicit) return explicit;
  let file = ".sokel-instance-id";
  if (token) file += "." + createHash("sha256").update(token).digest("hex").slice(0, 8);
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {
    /* first run: fall through, generate one and write it out */
  }
  const id = `${hostname()}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(file, id + "\n");
  } catch {
    return `${hostname()}-${process.pid}`;
  }
  return id;
}

export async function connectForever(opts: Parameters<typeof connect>[0], network: BrokerNetwork = "public"): Promise<NatsConnection> {
  // The native client recovers on missing PONGs; its default two-minute interval is
  // too long for the platform's lease when an established connection silently stalls.
  opts = { pingInterval: 10_000, maxPingOut: 2, ...opts };
  // INFO connect_urls must not add a public address to an explicitly internal reconnect pool.
  if (network === "internal") opts = { ...opts, ignoreClusterUpdates: true };
  for (;;) {
    try {
      const nc = await connect(opts);
      void logConnectionStatus(nc).catch(e => console.warn(`[sokel] connection status failed: ${errText(e)}`));
      return nc;
    } catch (e) {
      console.warn(`[sokel] could not connect to the platform (${errText(e)}), retrying in ${RETRY_MS / 1000}s…`);
      await sleep(RETRY_MS);
    }
  }
}

async function logConnectionStatus(nc: NatsConnection): Promise<void> {
  for await (const status of nc.status()) {
    if (status.type === "disconnect") {
      console.warn(`[sokel] disconnected from the platform: ${status.data} (reconnecting)`);
    } else if (status.type === "reconnect") {
      console.log(`[sokel] reconnected to the platform: ${status.data}`);
    } else if (status.type === "error") {
      console.warn(`[sokel] nats error: ${status.data}`);
    }
  }
}

function debounce(ms: number, fn: () => void): () => void {
  let timer: NodeJS.Timeout | undefined;
  return () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };
}

function traceTag(trace: Record<string, string>): string {
  const parts = ([["run_id", "run"], ["workflow_id", "wf"], ["node_id", "node"]] as const)
    .filter(([key]) => trace[key])
    .map(([key, label]) => `${label}=${trace[key]}`);
  return parts.length > 0 ? ` [${parts.join(" ")}]` : "";
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
