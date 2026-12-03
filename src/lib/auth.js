// Service-account auth: turn a GCP service-account key (JSON) into a short-lived
// OAuth2 access token, entirely client-side.
//
// Flow: build a signed JWT (RS256) asserting the SA identity + scope, then
// exchange it at the SA's token_uri for an access token
// (grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer).
//
// This module is deliberately environment-agnostic: it uses only WebCrypto
// (crypto.subtle), fetch, TextEncoder and atob/btoa — all available in both an
// MV3 service worker and Node 18+. That lets us unit-test token minting in Node
// against Google's real endpoint before trusting it in the extension.

import { SCOPES } from "./constants.js";

/** Uint8Array/ArrayBuffer -> base64url (no padding). */
function bytesToB64url(buf) {
  const arr = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** UTF-8 string -> base64url (no padding). */
function strToB64url(str) {
  return bytesToB64url(new TextEncoder().encode(str));
}

/** PEM (PKCS#8) -> DER ArrayBuffer. */
function pemToDer(pem) {
  const b64 = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(b64);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return der.buffer;
}

async function importPrivateKey(pemPkcs8) {
  return crypto.subtle.importKey(
    "pkcs8",
    pemToDer(pemPkcs8),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/** Build and sign a JWT asserting the SA identity for the given scope. */
export async function createSignedJwt(sa, scope = SCOPES) {
  if (!sa || !sa.client_email || !sa.private_key || !sa.token_uri) {
    throw new Error(
      "Invalid service-account key: expected client_email, private_key, token_uri.",
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: sa.client_email,
    scope,
    aud: sa.token_uri,
    iat: now,
    exp: now + 3600,
  };
  const unsigned =
    strToB64url(JSON.stringify(header)) + "." + strToB64url(JSON.stringify(claims));
  const key = await importPrivateKey(sa.private_key);
  const sig = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    key,
    new TextEncoder().encode(unsigned),
  );
  return unsigned + "." + bytesToB64url(sig);
}

/**
 * Exchange a signed JWT for an access token.
 * @returns {Promise<{accessToken: string, expiresAt: number}>} expiresAt is epoch ms.
 */
export async function fetchAccessToken(sa, scope = SCOPES) {
  const assertion = await createSignedJwt(sa, scope);
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });
  const res = await fetch(sa.token_uri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Token exchange failed: HTTP ${res.status} ${detail}`.trim());
  }
  const data = await res.json();
  if (!data.access_token) {
    throw new Error("Token exchange returned no access_token.");
  }
  return {
    accessToken: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
  };
}
