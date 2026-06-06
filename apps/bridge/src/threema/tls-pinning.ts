import { createHash, X509Certificate } from "node:crypto";
import tls, { type DetailedPeerCertificate, type PeerCertificate } from "node:tls";
import type { Logger } from "pino";

/**
 * SPKI certificate pinning for the headless Threema runtime (ARC-06 / SEC-09).
 *
 * Upstream Threema Desktop pins the public keys of its server certificates, but it does so in the
 * Electron main process (`setCertificateVerifyProc`), which does not exist in our headless Node
 * build — so the upstream `TLS_CERTIFICATE_PINS` list is inert here. This module re-implements the
 * same HPKP-style pinning at the Node TLS layer: it patches `tls.connect` to add an SPKI check on
 * top of the normal certificate validation, scoped to the Threema server domains. All Threema
 * traffic funnels through `tls.connect` (undici `WebSocket`/`fetch` for mediator/directory, plus
 * `node:https` for the blob fallback), so this single hook covers every connection the runtime
 * makes, while non-Threema hosts (Matrix, Postgres) are left to default validation.
 *
 * The pinned SPKIs are the public, sha256/base64 HPKP pins shipped by upstream
 * (`vendor/threema-desktop/apps/desktop/config/vite.config.ts`, `TLS_CERTIFICATE_PINS`). Keep them
 * in sync when bumping the vendor submodule. HPKP semantics: a connection is accepted if *any*
 * certificate in the presented chain matches *any* pin for the most specific matching domain.
 */

export interface ThreemaPinSet {
  /** The registrable base the pin set applies to, with `include-subdomains` semantics. */
  readonly base: string;
  /** sha256/base64 pins of the SubjectPublicKeyInfo of an accepted certificate in the chain. */
  readonly spkis: ReadonlySet<string>;
}

// Ordered most-specific base first, so a host like `ds-apip.test.threema.ch` matches the test pins
// rather than the broader `*.threema.ch` set (both would otherwise match by suffix).
const PIN_SETS: readonly ThreemaPinSet[] = [
  {
    base: "test.threema.ch",
    spkis: new Set(["Dvvb0s1E8Y2tG67GoyzIkmJNAebvOqQjz4TnPMq3yhI=", "bmsGGaIGEs1HWAUIE082NSPYTURvChScDmE7PjL+5RQ="])
  },
  {
    base: "sfu.threema.ch",
    spkis: new Set([
      "useMPV2qPBEgxVucMPuqexG27L64zFAksHh9BehZpY0=",
      "88JttF0tDWrGT6g8H9uEZ0T8xosvZtZwWlsZuD4NvHA=",
      "F82gDLif130AsVx454ZsMxPGl9EpzB5LqY39CzVKWDQ=",
      "Jo4Re5X+mksn/Ankgrnov07caZwkkT8NezJMQf1i8cI="
    ])
  },
  {
    base: "threema.com",
    spkis: new Set([
      "saKwtUPx8bCj9CW+c55nU2jb4aOpr0vBD8XMJveXq34=",
      "nZWRY8rNSEqxjQDQjaunWlUL+YBOTK1xN5Bb0wMq/K0=",
      "5AfgU7xFqhx5AS69cQZlAGv6JpmLm0A+Z6yBrLPOCP8=",
      "GGSYKwkV3h6SRIY16Ixsh8LEKuGuhx3B4CamRde4xgY=",
      "oD0JGdy32wZtoUT4n9ac3HLOgEosnx2kq+qaJnmtsQk=",
      "j4n4RTr0MLfQ3gBmONIFreXDq5/Kkb2oquVTmq0n5pI="
    ])
  },
  {
    base: "threema.ch",
    spkis: new Set([
      "vGQZ8hm2h+km+q7rnJ7kF9S17BwSY0rbhwjz6nIupf0=",
      "3L0bKTNfTwVUCjYqqhZXJIO03qC00bSnuxZFsb09OUo=",
      "NN6Lb+2AE7CN3HWZKoWOe6mmHROOnywWoKZYWL1oHIU=",
      "efJCZofFPR3oV/bBk0wmehqnhy3Vv+s9P+3sjhHem/E=",
      "2Vpy8qUQCqc2+Lg6BgRO8G6e6vh7NmvVHTljfwP/Pfk=",
      "KKBJHJn1PQSdNTmoAfhxqWTO61r8O8bPi/JeGtP/6gg="
    ])
  }
];

/** Returns the most specific pin set whose `base` matches `hostname` (incl. subdomains), if any. */
export function selectThreemaPinSet(hostname: string): ThreemaPinSet | undefined {
  const host = hostname.toLowerCase();
  return PIN_SETS.find((set) => host === set.base || host.endsWith(`.${set.base}`));
}

/** Computes the sha256/base64 pin of a certificate's SubjectPublicKeyInfo from its DER bytes. */
export function certificateSpkiSha256(der: Buffer): string {
  const spki = new X509Certificate(der).publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("base64");
}

/**
 * Pure pinning decision: returns `undefined` if `hostname` is not pinned, or if any of the
 * presented chain SPKIs matches a pin for the most specific matching domain; otherwise an Error.
 */
export function evaluatePinnedChain(hostname: string, chainSpkis: readonly string[]): Error | undefined {
  const pinSet = selectThreemaPinSet(hostname);
  if (pinSet === undefined) {
    return undefined;
  }
  if (chainSpkis.some((spki) => pinSet.spkis.has(spki))) {
    return undefined;
  }
  return new Error(
    `TLS certificate pinning failure for ${hostname}: no certificate in the presented chain matches the pinned SPKIs`
  );
}

function collectChainSpkis(leaf: DetailedPeerCertificate): string[] {
  const spkis: string[] = [];
  const seen = new Set<string>();
  let certificate: DetailedPeerCertificate | undefined = leaf;
  while (certificate?.raw !== undefined && !seen.has(certificate.fingerprint256)) {
    seen.add(certificate.fingerprint256);
    spkis.push(certificateSpkiSha256(certificate.raw));
    const issuer: DetailedPeerCertificate | undefined = certificate.issuerCertificate;
    // The chain ends at a self-signed certificate, where `issuerCertificate` points at itself.
    if (issuer === undefined || issuer === certificate) {
      break;
    }
    certificate = issuer;
  }
  return spkis;
}

/** Verifies the pinned SPKI constraint for a peer certificate (after normal identity checks). */
export function verifyCertificatePinning(
  hostname: string,
  certificate: PeerCertificate,
  logger?: Logger
): Error | undefined {
  if (selectThreemaPinSet(hostname) === undefined) {
    return undefined;
  }
  const chainSpkis = collectChainSpkis(certificate as DetailedPeerCertificate);
  const error = evaluatePinnedChain(hostname, chainSpkis);
  if (error !== undefined) {
    logger?.error({ hostname }, "TLS certificate pin mismatch — rejecting Threema connection");
  }
  return error;
}

let pinningInstalled = false;

/**
 * Installs SPKI pinning for Threema server domains by wrapping `tls.connect` so that every TLS
 * connection's `checkServerIdentity` runs the normal identity check and then the pin check.
 * Idempotent. Call once at worker startup, before the runtime opens any connection.
 */
export function installThreemaTlsPinning(logger?: Logger): void {
  if (pinningInstalled) {
    return;
  }
  pinningInstalled = true;

  const originalConnect = tls.connect;
  const augment = (options: tls.ConnectionOptions): void => {
    const baseCheck = options.checkServerIdentity ?? tls.checkServerIdentity;
    options.checkServerIdentity = (hostname, certificate) =>
      baseCheck(hostname, certificate) ?? verifyCertificatePinning(hostname, certificate, logger);
  };

  const patched = (...args: unknown[]): tls.TLSSocket => {
    // undici (WebSocket/fetch) and node:https all call `tls.connect` with an options object; find
    // it and add our pin-aware identity check. Non-object call forms are passed through untouched.
    for (const arg of args) {
      if (arg !== null && typeof arg === "object") {
        augment(arg);
        break;
      }
    }
    return (originalConnect as (...callArgs: unknown[]) => tls.TLSSocket)(...args);
  };

  tls.connect = patched;
  logger?.info("Threema TLS certificate pinning installed");
}
