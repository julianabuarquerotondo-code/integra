import { createHash, timingSafeEqual } from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 2_000_000;
const MAX_BASE64_CHARS = 1_800_000;
const MAX_PDF_BYTES = 1_250_000;
const MAX_PROVIDER_RESPONSE_BYTES = 16_384;
const PROVIDER_TIMEOUT_MS = 15_000;
const RESEND_URL = "https://api.resend.com/emails";
const FILENAME = /^triagem-integra-INT-[A-Z0-9-]+\.pdf$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const RESPONSE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

type Attachment = { filename: string; content: string };
type Payload = {
  subject: string;
  text: string;
  reply_to?: string;
  attachments: Attachment[];
};
type ProviderConfig = { apiKey: string; from: string; to: string };

class BodyTooLarge extends Error {}

function response(body: Record<string, unknown>, status = 200, extraHeaders?: HeadersInit) {
  const headers = new Headers(extraHeaders);
  headers.set("Cache-Control", "no-store, private");
  headers.set("X-Content-Type-Options", "nosniff");
  return Response.json(body, { status, headers });
}

function failure(status: number) {
  const error = status === 401 ? "Não autorizado." : status === 503
    ? "Serviço indisponível." : status === 400 || status === 413 || status === 415
      ? "Solicitação inválida." : "Não foi possível enviar a triagem.";
  return response({ error }, status);
}

function authenticate(request: Request): Response | null {
  const secret = process.env.INTEGRA_TRIAGE_RELAY_SECRET;
  if (!secret || secret.length < 32 || secret.length > 512 || /[^\x21-\x7e]/.test(secret)) {
    return failure(503);
  }
  const authorization = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([\x21-\x7e]{1,512})$/i.exec(authorization);
  const provided = match?.[1] ?? "";
  // Hash first so timingSafeEqual always compares fixed-length digests.
  const expectedHash = createHash("sha256").update(secret).digest();
  const providedHash = createHash("sha256").update(provided).digest();
  const equal = timingSafeEqual(expectedHash, providedHash);
  return match && equal ? null : failure(401);
}

function isEmail(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 254 || !EMAIL.test(value)) return false;
  const local = value.slice(0, value.indexOf("@"));
  return local.length <= 64 && !local.startsWith(".") && !local.endsWith(".") && !local.includes("..");
}

function providerConfig(): ProviderConfig | null {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.RESEND_FROM_EMAIL?.trim();
  const to = process.env.INSTITUTE_EMAIL?.trim();
  if (!apiKey || apiKey.length > 1_000 || /[^\x21-\x7e]/.test(apiKey)
    || !from || from.length > 320 || /[\x00-\x1f\x7f]/.test(from) || !isEmail(to)) return null;
  return { apiKey, from, to };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function validatePayload(value: unknown): Payload | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["subject", "text", "reply_to", "attachments"])) return null;
  if (typeof value.subject !== "string" || !value.subject.trim() || value.subject.length > 200
    || /[\x00-\x1f\x7f]/.test(value.subject)) return null;
  if (typeof value.text !== "string" || !value.text.trim() || value.text.length > 4_000
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value.text)) return null;
  if ("reply_to" in value && !isEmail(value.reply_to)) return null;
  if (!Array.isArray(value.attachments) || value.attachments.length !== 1) return null;

  const attachments: Attachment[] = [];
  for (const attachment of value.attachments) {
    if (!isRecord(attachment) || !hasOnlyKeys(attachment, ["filename", "content"])) return null;
    const { filename, content } = attachment;
    if (typeof filename !== "string" || filename.length > 160 || !FILENAME.test(filename)) return null;
    if (typeof content !== "string" || content.length === 0 || content.length > MAX_BASE64_CHARS
      || content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content)) return null;
    const decoded = Buffer.from(content, "base64");
    if (decoded.length > MAX_PDF_BYTES || decoded.length < 5
      || !decoded.subarray(0, 5).equals(Buffer.from("%PDF-", "ascii"))
      || decoded.toString("base64") !== content) return null;
    attachments.push({ filename, content });
  }

  return {
    subject: value.subject,
    text: value.text,
    ...(typeof value.reply_to === "string" ? { reply_to: value.reply_to } : {}),
    attachments,
  };
}

async function readBounded(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let complete = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) { complete = true; break; }
      total += value.byteLength;
      if (total > limit) throw new BodyTooLarge();
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function GET(request: Request) {
  const authFailure = authenticate(request);
  if (authFailure) return authFailure;
  const ready = providerConfig() !== null;
  return response({ ready }, ready ? 200 : 503);
}

// Next.js otherwise generates OPTIONS automatically. This relay is server-to-server.
export function OPTIONS() {
  return response({ error: "Método não permitido." }, 405, { Allow: "GET, POST" });
}

export async function POST(request: Request) {
  const authFailure = authenticate(request);
  if (authFailure) return authFailure;
  const config = providerConfig();
  if (!config) return failure(503);

  const idempotencyKey = request.headers.get("idempotency-key") ?? "";
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) return failure(400);
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  const contentEncoding = request.headers.get("content-encoding");
  if (contentType !== "application/json" || (contentEncoding && contentEncoding.toLowerCase() !== "identity")) {
    return failure(415);
  }
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) return failure(400);
    if (Number(contentLength) > MAX_BODY_BYTES) return failure(413);
  }

  let payload: Payload | null;
  try {
    const bytes = await readBounded(request.body, MAX_BODY_BYTES);
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    payload = validatePayload(JSON.parse(json));
  } catch (error) {
    return failure(error instanceof BodyTooLarge ? 413 : 400);
  }
  if (!payload) return failure(400);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  try {
    const upstream = await fetch(RESEND_URL, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        from: config.from,
        to: [config.to],
        subject: payload.subject,
        text: payload.text,
        ...(payload.reply_to ? { reply_to: payload.reply_to } : {}),
        attachments: payload.attachments,
      }),
    });
    if (!upstream.ok) {
      void upstream.body?.cancel().catch(() => undefined);
      return failure(502);
    }
    const bytes = await readBounded(upstream.body, MAX_PROVIDER_RESPONSE_BYTES);
    const result: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isRecord(result) || typeof result.id !== "string" || !RESPONSE_ID.test(result.id)) return failure(502);
    return response({ id: result.id });
  } catch {
    return failure(controller.signal.aborted ? 504 : 502);
  } finally {
    clearTimeout(timeout);
  }
}
