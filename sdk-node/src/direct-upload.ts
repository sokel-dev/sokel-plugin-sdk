// Copyright 2026 The Sokel Authors
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";

export type UploadGrant = { direct: false } | {
  direct: true;
  uploadId: string;
  url: string;
  method: "PUT" | "POST";
  headers?: Record<string, string>;
  fields?: Record<string, string>;
  expiresAt: string;
};

type DirectGrant = Extract<UploadGrant, { direct: true }>;

export async function sendDirectUpload(grant: DirectGrant, src: AsyncIterable<Uint8Array>, size: number): Promise<void> {
  const url = new URL(grant.url);
  const remaining = Date.parse(grant.expiresAt) - Date.now();
  if (!grant.uploadId || !Number.isFinite(remaining) || remaining <= 0 ||
      (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password ||
      (grant.method !== "PUT" && grant.method !== "POST")) {
    throw new Error("invalid direct upload grant");
  }
  const headers = new Headers(grant.headers);
  let prefix = Buffer.alloc(0);
  let suffix = Buffer.alloc(0);
  if (grant.method === "POST") {
    const boundary = randomBytes(24).toString("hex");
    const fields = ["key", "token"].map((key) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${grant.fields?.[key] ?? ""}\r\n`,
    );
    const mime = headers.get("Content-Type") ?? "application/octet-stream";
    prefix = Buffer.from(fields.join("") +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="upload"\r\nContent-Type: ${mime}\r\n\r\n`);
    suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
    headers.set("Content-Type", `multipart/form-data; boundary=${boundary}`);
  }
  headers.set("Content-Length", String(size + prefix.length + suffix.length));

  async function* body() {
    if (prefix.length) yield prefix;
    let left = size;
    for await (const chunk of src) {
      const part = chunk.subarray(0, left);
      yield part;
      left -= part.length;
      if (left === 0) break;
    }
    if (left !== 0) throw new Error("file ended before its declared size");
    if (suffix.length) yield suffix;
  }

  const init: RequestInit & { duplex: "half" } = {
    method: grant.method, headers, duplex: "half", redirect: "error",
    body: Readable.toWeb(Readable.from(body())) as ReadableStream<Uint8Array>,
    signal: AbortSignal.timeout(remaining),
  };
  const response = await fetch(url, init);
  await response.body?.cancel();
  if (!response.ok) throw new Error(`direct upload rejected by storage: HTTP ${response.status}`);
}
