import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { IncomingMessage } from "node:http";
import type { Attachment } from "../shared/types.ts";

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
  "application/zip": "zip",
};

const EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
};

export class UploadError extends Error {}

function sniffMime(buf: Buffer): string | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return "application/zip";
  return null;
}

export function validateAndSniff(filename: string, data: Buffer): { mime: string; ext: string } {
  if (data.length === 0) throw new UploadError("The file is empty.");
  if (data.length > MAX_UPLOAD_BYTES) throw new UploadError("The file is larger than 10 MB.");
  const ext = (filename.split(".").pop() ?? "").toLowerCase();
  if (ext === "html" || ext === "htm" || ext === "svg" || ext === "js" || ext === "mjs" || ext === "exe" || ext === "sh") {
    throw new UploadError("That file type is not allowed.");
  }
  if (["png", "jpg", "jpeg", "gif", "webp", "pdf", "zip"].includes(ext)) {
    const sniffed = sniffMime(data);
    const expectedByExt = EXT_MIME[ext === "jpeg" ? "jpg" : ext];
    if (!sniffed || sniffed !== expectedByExt) throw new UploadError("The file contents do not match its type.");
    return { mime: sniffed, ext: ext === "jpeg" ? "jpg" : ext };
  }
  if (["txt", "md", "csv", "json"].includes(ext)) {
    // Text types: reject binary or markup-looking content.
    const head = data.subarray(0, 512).toString("utf8");
    if (head.includes("\u0000")) throw new UploadError("The file contents do not match its type.");
    return { mime: EXT_MIME[ext], ext };
  }
  throw new UploadError("That file type is not allowed.");
}

export interface ParsedUpload {
  fields: Record<string, string>;
  file: { filename: string; data: Buffer } | null;
}

export async function parseMultipart(req: IncomingMessage, maxBytes = MAX_UPLOAD_BYTES + 1024 * 1024): Promise<ParsedUpload> {
  const contentType = req.headers["content-type"] ?? "";
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!m) throw new UploadError("Expected a multipart upload.");
  const boundary = m[1] ?? m[2];
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new UploadError("The upload is too large.");
    chunks.push(chunk as Buffer);
  }
  const body = Buffer.concat(chunks);
  const delim = Buffer.from(`--${boundary}`);
  const fields: Record<string, string> = {};
  let file: ParsedUpload["file"] = null;
  let start = body.indexOf(delim);
  while (start >= 0) {
    const next = body.indexOf(delim, start + delim.length);
    if (next < 0) break;
    const part = body.subarray(start + delim.length + 2, next - 2); // skip CRLF after boundary and before next
    const sep = part.indexOf("\r\n\r\n");
    if (sep > 0) {
      const headers = part.subarray(0, sep).toString("utf8");
      const content = part.subarray(sep + 4);
      const nameMatch = /name="([^"]+)"/.exec(headers);
      const fileMatch = /filename="([^"]*)"/.exec(headers);
      const fieldName = nameMatch?.[1] ?? "";
      if (fileMatch) {
        const filename = fileMatch[1].replace(/[\\/]/g, "_").slice(0, 200) || "file";
        file = { filename, data: Buffer.from(content) };
      } else if (fieldName) {
        fields[fieldName] = content.toString("utf8");
      }
    }
    start = next;
  }
  return { fields, file };
}

export function storeUpload(
  db: DatabaseSync,
  dataDir: string,
  opts: { botId: string; threadId: string | null; buffer: Buffer; filename: string; mime: string; ext: string },
): Attachment {
  const id = randomUUID();
  const dir = join(dataDir, "uploads", opts.botId, opts.threadId ?? "unfiled");
  mkdirSync(dir, { recursive: true });
  const storedName = `${id}.${opts.ext}`;
  writeFileSync(join(dir, storedName), opts.buffer);
  const createdAt = Date.now();
  db.prepare(
    `INSERT INTO attachments (id, message_id, bot_id, thread_id, filename, stored_name, mime, size, created_at)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, opts.botId, opts.threadId, opts.filename, storedName, opts.mime, opts.buffer.length, createdAt);
  return {
    id,
    messageId: null,
    botId: opts.botId,
    threadId: opts.threadId,
    filename: opts.filename,
    storedName,
    mime: opts.mime,
    size: opts.buffer.length,
    createdAt,
  };
}

export function attachmentPath(dataDir: string, att: { botId: string; threadId: string | null; storedName: string }): string {
  return join(dataDir, "uploads", att.botId, att.threadId ?? "unfiled", att.storedName);
}

export function deleteAttachmentFile(dataDir: string, att: { botId: string; threadId: string | null; storedName: string }): void {
  try {
    unlinkSync(attachmentPath(dataDir, att));
  } catch {
    // ignore
  }
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}
