/**
 * Which sign-in / pass service Ship trusts, from Worker settings only.
 *
 * Hosted Ship sets the `ACCOUNT_*` values for `https://dinkuskit.com` in the
 * dashboard and leaves `ACCOUNT_URL` unset, so its behaviour is unchanged.
 * A self-hosted Worker sets `ACCOUNT_URL` to the HTTPS origin of its own
 * pass service instead; the issuer, JWKS, sign-in and token URLs below are
 * derived from it with the hosted service's paths. A single `ACCOUNT_*`
 * value, when set, overrides the derived one. Nothing in a request can name
 * an issuer. Invalid or non-HTTPS settings fail closed: no config, no passes.
 */
export const HOSTED_ACCOUNT_URL = "https://dinkuskit.com";
export const DEFAULT_AUDIENCE = "dinkus-ship";

export interface AccountConfig {
  issuer: string;
  audience: string;
  jwksUrl: string;
  signinUrl: string;
  tokenUrl: string;
}

const CONTROL = /[\u0000-\u0020\u007f]/;

function httpsUrl(value: string): URL | null {
  if (!value || value.length > 2048 || CONTROL.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname && !url.username && !url.password && !url.search && !url.hash ? url : null;
  } catch {
    return null;
  }
}

/** A strict HTTPS origin with no path, credentials, query or fragment, or null. */
function httpsOrigin(value: string): string | null {
  const trimmed = value.endsWith("/") ? value.slice(0, -1) : value;
  const url = httpsUrl(trimmed);
  return url && url.pathname === "/" && url.origin === trimmed ? url.origin : null;
}

function endpoint(value: string | undefined, derived: string): string | null {
  if (value === undefined || value === "") return derived;
  return httpsUrl(value) ? value : null;
}

/** The trusted pass service for this deployment, or null when it is not safely configured. */
export function accountConfig(env: Env): AccountConfig | null {
  const baseValue = typeof env.ACCOUNT_URL === "string" ? env.ACCOUNT_URL.trim() : "";
  if (baseValue) {
    const base = httpsOrigin(baseValue);
    if (!base) return null;
    const issuer = endpoint(env.ACCOUNT_ISSUER, `${base}/account`);
    const jwksUrl = endpoint(env.ACCOUNT_JWKS_URL, `${base}/account/.well-known/jwks.json`);
    const signinUrl = endpoint(env.ACCOUNT_SIGNIN_URL, `${base}/account/ship-sign-in`);
    const tokenUrl = endpoint(env.ACCOUNT_TOKEN_URL, `${base}/api/ship-sign-in/token`);
    const audience = env.ACCOUNT_AUDIENCE ? env.ACCOUNT_AUDIENCE : DEFAULT_AUDIENCE;
    if (!issuer || !jwksUrl || !signinUrl || !tokenUrl || CONTROL.test(audience) || audience.length > 200) return null;
    return { issuer, audience, jwksUrl, signinUrl, tokenUrl };
  }
  // Hosted path, unchanged: every value is set on the Worker explicitly.
  const { ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: audience, ACCOUNT_JWKS_URL: jwksUrl, ACCOUNT_SIGNIN_URL: signinUrl, ACCOUNT_TOKEN_URL: tokenUrl } = env;
  if (!issuer || !audience || !jwksUrl || !httpsUrl(issuer) || !httpsUrl(jwksUrl)) return null;
  if ((signinUrl && !httpsUrl(signinUrl)) || (tokenUrl && !httpsUrl(tokenUrl))) return null;
  return { issuer, audience, jwksUrl, signinUrl: signinUrl ?? "", tokenUrl: tokenUrl ?? "" };
}

