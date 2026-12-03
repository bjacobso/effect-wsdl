import { Clock, Duration, Effect, Layer, Option, Redacted } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Base64 } from "effect/encoding";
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
const wsseCryptoLayer = Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto);

/**
 * Builds an Effect producing a WS-Security `<wsse:Security>` raw SOAP header
 * containing a `<wsse:UsernameToken>` (PasswordText or PasswordDigest) and
 * an optional `<wsu:Timestamp>`.
 *
 * Uses Effect's `Clock`, `effect/crypto` (`SecureRandom`, `Digest`), and
 * `effect/encoding` (`Base64`) for portable digest generation.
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
      const { digestBase64, nonceBase64 } = yield* Effect.gen(function* () {
        const random = yield* SecureRandom.SecureRandom;
        const digestSvc = yield* Digest.Digest;
        const nonceBytes = yield* random.randomBytes(16);
        const createdBytes = textEncoder.encode(created);
        const passwordBytes = textEncoder.encode(rawPassword);
        const combined = new Uint8Array(
          nonceBytes.byteLength + createdBytes.byteLength + passwordBytes.byteLength,
        );
        combined.set(nonceBytes, 0);
        combined.set(createdBytes, nonceBytes.byteLength);
        combined.set(passwordBytes, nonceBytes.byteLength + createdBytes.byteLength);

        const digestBytes = yield* digestSvc.digest(Digest.sha1, combined);
        return {
          digestBase64: Base64.encode(digestBytes),
          nonceBase64: Base64.encode(nonceBytes),
        };
      }).pipe(Effect.provide(wsseCryptoLayer));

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
