import { Clock, Duration, Effect, Option, Redacted } from "effect";
import { escapeXml } from "../xml.js";
import type { RawSoapHeader } from "./invoke.js";

export const WSSE_NS =
  "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd";
export const WSU_NS =
  "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd";
export const WSSE_PASSWORD_TEXT =
  "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordText";
export const WSSE_PASSWORD_DIGEST =
  "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest";
export const WSSE_BASE64_ENCODING =
  "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary";

export interface WsseUsernameTokenOptions {
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
  readonly digest?: boolean;
  readonly timestampTtl?: Duration.Input;
}

const textEncoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/**
 * Builds an Effect producing a WS-Security `<wsse:Security>` raw SOAP header
 * containing a `<wsse:UsernameToken>` (PasswordText or PasswordDigest) and
 * an optional `<wsu:Timestamp>`.
 *
 * Uses Effect's `Clock` for timestamps and Web Crypto (`crypto.getRandomValues`
 * and `crypto.subtle.digest("SHA-1", ...)`) for portable digest generation.
 */
export function wsseUsernameToken(options: WsseUsernameTokenOptions): Effect.Effect<RawSoapHeader> {
  return Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const created = new Date(nowMs).toISOString();

    let timestampXml = "";
    if (options.timestampTtl !== undefined) {
      const parsed = Duration.fromInput(options.timestampTtl);
      if (
        Option.isNone(parsed) ||
        !Duration.isFinite(parsed.value) ||
        !Duration.isPositive(parsed.value)
      ) {
        return yield* Effect.die(new Error("Invalid WS-Security timestampTtl"));
      }
      const expires = new Date(nowMs + Duration.toMillis(parsed.value)).toISOString();
      timestampXml = `<wsu:Timestamp><wsu:Created>${created}</wsu:Created><wsu:Expires>${expires}</wsu:Expires></wsu:Timestamp>`;
    }

    const escapedUsername = escapeXml(options.username);
    const rawPassword = Redacted.value(options.password);

    let tokenBody: string;
    if (options.digest) {
      const nonceBytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(nonceBytes);
      const createdBytes = textEncoder.encode(created);
      const passwordBytes = textEncoder.encode(rawPassword);
      const combined = new Uint8Array(
        nonceBytes.byteLength + createdBytes.byteLength + passwordBytes.byteLength,
      );
      combined.set(nonceBytes, 0);
      combined.set(createdBytes, nonceBytes.byteLength);
      combined.set(passwordBytes, nonceBytes.byteLength + createdBytes.byteLength);

      const digestBuffer = yield* Effect.promise(() =>
        globalThis.crypto.subtle.digest("SHA-1", combined),
      );
      const digestBase64 = toBase64(new Uint8Array(digestBuffer));
      const nonceBase64 = toBase64(nonceBytes);

      tokenBody =
        `<wsse:Username>${escapedUsername}</wsse:Username>` +
        `<wsse:Password Type="${WSSE_PASSWORD_DIGEST}">${digestBase64}</wsse:Password>` +
        `<wsse:Nonce EncodingType="${WSSE_BASE64_ENCODING}">${nonceBase64}</wsse:Nonce>` +
        `<wsu:Created>${created}</wsu:Created>`;
    } else {
      tokenBody =
        `<wsse:Username>${escapedUsername}</wsse:Username>` +
        `<wsse:Password Type="${WSSE_PASSWORD_TEXT}">${escapeXml(rawPassword)}</wsse:Password>`;
    }

    const xml =
      `<wsse:Security xmlns:wsse="${WSSE_NS}" xmlns:wsu="${WSU_NS}">` +
      `${timestampXml}<wsse:UsernameToken>${tokenBody}</wsse:UsernameToken>` +
      `</wsse:Security>`;

    return { _tag: "RawSoapHeader", xml } as const;
  });
}
