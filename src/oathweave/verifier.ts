/**
 * The Oathweave access-token verifier: RS256 against the issuer's JWKS, exact issuer and
 * audience, bounded lifetime with clock tolerance, user/service principal rules, and an
 * optional online session check through userinfo with a short shared cache.
 *
 * Failure is closed: every refusal is an `OathweaveError` (401, 403 or 503).
 */
import { createHash } from 'node:crypto';
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  customFetch,
  decodeProtectedHeader,
  errors as joseErrors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
} from 'jose';
import {
  CLIENT_ID_CLAIMS,
  OATHWEAVE_MAX_LIFETIME_SEC,
  principalFromClaims,
  type AcceptPrincipal,
  type ClientIdClaim,
  type OathweaveLifetimeLimits,
  type OathweavePrincipal,
  type OathweaveServicePrincipal,
  type OathweaveUserPrincipal,
} from './claims.js';
import { assertOathweaveEndpoint, nativeIssuerList, type EndpointOptions } from './endpoint.js';
import { OathweaveError } from './errors.js';
import { readJsonBounded } from '../fetch/index.js';
import { accessTokenCriticalHeaders, expandAccessTokenGrants } from './access-token-grants.js';

export { OATHWEAVE_MAX_LIFETIME_SEC } from './claims.js';
export { OATHWEAVE_NATIVE_ISSUER_PATTERN } from './endpoint.js';

/** How long a userinfo answer is reused, measured from when its request started. */
export const OATHWEAVE_SESSION_CACHE_TTL_MS = 10_000;
/** How often a long-lived connection should re-check its token. */
export const OATHWEAVE_STREAM_RECHECK_MS = 5_000;
/** Failed session checks are remembered this long, so one failing request does not verify twice. */
export const OATHWEAVE_FAILED_CHECK_TTL_MS = 2_000;
export const OATHWEAVE_SESSION_CACHE_MAX = 5_000;
export const OATHWEAVE_REQUEST_TIMEOUT_MS = 3_000;
/** The largest userinfo response read. A real one is well under 1 KiB. */
export const OATHWEAVE_USERINFO_MAX_BYTES = 65_536;
export const OATHWEAVE_DEFAULT_CLOCK_TOLERANCE_SEC = 30;
/** Longest accepted compact token. Real Oathweave tokens are well under 4 KiB. */
export const OATHWEAVE_MAX_TOKEN_LENGTH = 16_384;

export interface OathweaveVerifierOptions extends EndpointOptions, JwksRefreshOptions {
  /**
   * Accepted issuer, or issuers. Each must be an https URL. May be omitted (or empty) only for
   * a service-only verifier of native-issuer tokens: `nativeIssuers` non-empty, `accept:
   * 'service'` and `nativeIssuerAccept: 'service'` (the default).
   */
  readonly issuer?: string | readonly string[];
  /**
   * Oathweave's native issuer identifiers (its `JWT_ISSUER`, for example `hive-iam`) to accept
   * as well. Oathweave signs client-credentials tokens with its native issuer unless the
   * client's policy selects the browser issuer, and with the same keys, so these tokens are
   * verified against the same `jwksUrl` or `keys`. Each must match
   * `OATHWEAVE_NATIVE_ISSUER_PATTERN`. Defaults to none: a native issuer is never accepted
   * unless it is listed here.
   */
  readonly nativeIssuers?: readonly string[];
  /**
   * Which principals a native issuer may sign for. Defaults to `service`: suite user tokens
   * come from browser clients, which Oathweave always signs with the https issuer.
   */
  readonly nativeIssuerAccept?: AcceptPrincipal;
  /** This service's resource audience, for example `hivemem`. Matched exactly. */
  readonly audience: string;
  /** The issuer's JWKS endpoint. Required unless `keys` is given. */
  readonly jwksUrl?: string;
  /**
   * The userinfo endpoint. When set, user tokens are also checked online, so a signed-out
   * session stops working within the cache TTL. Recommended for every product.
   */
  readonly userinfoUrl?: string;
  /** A local JWKS or a jose key resolver, instead of fetching `jwksUrl`. */
  readonly keys?: JSONWebKeySet | JWTVerifyGetKey;
  /** Which principals `verify()` accepts by default. Defaults to `user`. */
  readonly accept?: AcceptPrincipal;
  /** Seconds of clock skew tolerated on `exp`, `nbf` and `iat`. Defaults to 30. */
  readonly clockToleranceSec?: number;
  /**
   * Largest `exp - iat` and token age in seconds: one limit for every token, or one per
   * principal kind (`{ user: 900, service: 300 }`). Each defaults to 900.
   */
  readonly maxLifetimeSec?: number | OathweaveLifetimeLimits;
  readonly fetch?: typeof fetch;
  /** Clock in epoch milliseconds. */
  readonly now?: () => number;
  readonly requestTimeoutMs?: number;
  /** How long fetched keys are trusted before a refetch. Defaults to 10 minutes. */
  readonly jwksCacheMaxAgeMs?: number;
  /** Minimum time between refetches triggered by an unknown `kid` (key rotation). Defaults to 30 s. */
  readonly jwksCooldownMs?: number;
  /**
   * How long a userinfo answer is reused, in milliseconds. Defaults to 10 000; 0 checks the
   * session online on every call.
   */
  readonly sessionCacheTtlMs?: number;
  readonly sessionCacheMax?: number;
  /**
   * Refuse a token without a `roles` array. Defaults to false, where an absent `roles` claim
   * means no roles. A present claim that is not a string array is always refused.
   */
  readonly requireRoles?: boolean;
  /**
   * Which claim names supply the client ID: `clientId` (Oathweave), `client_id` (RFC 9068) or
   * `either` (the default). When both claims are present they must agree in every mode.
   */
  readonly clientIdClaim?: ClientIdClaim;
}

export interface VerifyOptions {
  /** Override the verifier's default `accept` for this call. */
  readonly accept?: AcceptPrincipal;
}

export interface OathweaveVerifier {
  /** The accepted https issuers. */
  readonly issuers: readonly string[];
  /** The accepted native issuer identifiers; empty unless configured. */
  readonly nativeIssuers: readonly string[];
  readonly audience: string;
  verify(token: string, options?: VerifyOptions): Promise<OathweavePrincipal>;
  verifyUser(token: string): Promise<OathweaveUserPrincipal>;
  verifyService(token: string): Promise<OathweaveServicePrincipal>;
  /** Verify an `Authorization` header value. A missing header is `missing_token`. */
  verifyAuthorization(header: string | null | undefined, options?: VerifyOptions): Promise<OathweavePrincipal>;
  /** Forget every cached session answer. */
  clearSessionCache(): void;
  /**
   * Forget the cached session answers for one Oathweave session (the token's `sessionId`), for
   * example when the product learns that it was signed out or revoked. The next request with a
   * token of that session asks userinfo again. Returns how many answers were dropped.
   */
  invalidateSession(sessionId: string): number;
  /** Forget the cached session answers for every session of one user (`sub`). Returns how many were dropped. */
  invalidateSubject(subject: string): number;
}

const BEARER = /^Bearer[ ]+([A-Za-z0-9\-._~+/]+=*)[ ]*$/i;

/**
 * The token in an `Authorization: Bearer` header (RFC 6750). Undefined when there is no
 * header; throws `malformed_token` when there is one but it is not a single bearer token.
 */
export function parseBearerToken(header: string | null | undefined): string | undefined {
  if (header === undefined || header === null || header === '') return undefined;
  const match = BEARER.exec(header);
  if (!match?.[1]) throw new OathweaveError('malformed_token');
  return match[1];
}

/** The largest JWKS response a verifier reads. A larger answer is `jwks_unavailable`. */
export const OATHWEAVE_JWKS_MAX_BYTES = 262_144;
/** The longest `jwksStaleIfErrorMs`: keys older than a day are never trusted on a failed refresh. */
export const OATHWEAVE_JWKS_MAX_STALE_MS = 86_400_000;

/** A successful JWKS fetch (`onJwksRefresh`). */
export interface JwksRefreshEvent {
  /** How many keys the set holds. */
  readonly keys: number;
  /** Epoch milliseconds. */
  readonly fetchedAt: number;
}

/** A failed JWKS fetch (`onJwksError`). */
export interface JwksErrorEvent {
  /** Why: the transport error, a non-200 status, an oversized or malformed key set. Never logged with a token. */
  readonly error: unknown;
  /** True when the last good key set was served instead (within `jwksStaleIfErrorMs`). */
  readonly stale: boolean;
  /** Milliseconds since the last good key set was fetched; undefined when there was none. */
  readonly ageMs: number | undefined;
}

/** JWKS refresh behaviour for a verifier that fetches `jwksUrl`. Ignored with `keys`. */
export interface JwksRefreshOptions {
  /**
   * When a refresh fails, keep trusting the last good key set if it was fetched at most this
   * many milliseconds ago (stale-if-error), instead of answering `jwks_unavailable`. The stale
   * set is then trusted for another `jwksCacheMaxAgeMs`, so a key set is never trusted longer
   * than this plus `jwksCacheMaxAgeMs` after its fetch. 0 (the default) never serves stale keys.
   * At most `OATHWEAVE_JWKS_MAX_STALE_MS`. An unknown `kid` is still refused while stale.
   */
  readonly jwksStaleIfErrorMs?: number;
  /** Called after every successful JWKS fetch, for metrics. A throw is ignored. */
  readonly onJwksRefresh?: (event: JwksRefreshEvent) => void;
  /** Called after every failed JWKS fetch, for metrics. A throw is ignored. */
  readonly onJwksError?: (event: JwksErrorEvent) => void;
}

function isJwksLike(value: unknown): value is { keys: unknown[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = (value as { keys?: unknown }).keys;
  return Array.isArray(keys) && keys.every(key => !!key && typeof key === 'object' && !Array.isArray(key));
}

function quietly<T>(callback: ((event: T) => void) | undefined, event: T): void {
  try { callback?.(event); } catch { /* a metrics callback never changes the answer */ }
}

/**
 * The JWKS transport, used for every fetch of `jwksUrl`: the response is read with a size bound
 * and checked to be a key set before jose sees it, so an endpoint that answers without end, or
 * with something else, cannot make the verifier hold an unbounded body. It also carries refresh
 * reporting and stale-if-error, which need the failure to be known here.
 */
function jwksTransport(request: typeof fetch, options: JwksRefreshOptions): (url: string, init: RequestInit) => Promise<Response> {
  const staleMs = options.jwksStaleIfErrorMs ?? 0;
  let lastGood: { body: string; fetchedAt: number } | undefined;
  const answer = (body: string): Response => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  return async (url, init) => {
    let body: string;
    let count: number;
    try {
      const response = await request(url, init);
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`The JWKS endpoint answered HTTP ${response.status}`);
      }
      const json = await readJsonBounded(response, OATHWEAVE_JWKS_MAX_BYTES, init.signal ? { signal: init.signal } : {});
      if (!isJwksLike(json)) throw new Error('The JWKS endpoint did not answer a key set');
      body = JSON.stringify(json);
      count = json.keys.length;
    } catch (error) {
      const ageMs = lastGood ? Date.now() - lastGood.fetchedAt : undefined;
      const stale = lastGood !== undefined && ageMs !== undefined && staleMs > 0 && ageMs <= staleMs;
      quietly(options.onJwksError, { error, stale, ageMs });
      if (stale && lastGood) return answer(lastGood.body);
      throw error;
    }
    const fetchedAt = Date.now();
    lastGood = { body, fetchedAt };
    quietly(options.onJwksRefresh, { keys: count, fetchedAt });
    return answer(body);
  };
}

/** Errors from the key source that mean "could not get keys", not "bad token". */
export class KeySourceUnavailable extends Error {}

/** Where a verifier gets its keys: a local JWKS, a jose resolver or the issuer's JWKS URL. */
export interface KeySourceOptions extends JwksRefreshOptions {
  readonly jwksUrl?: string | undefined;
  readonly keys?: JSONWebKeySet | JWTVerifyGetKey | undefined;
  readonly jwksCacheMaxAgeMs?: number | undefined;
  readonly jwksCooldownMs?: number | undefined;
}

/** Shared with the recent-authentication check (not exported from the package). */
export function keySource(options: KeySourceOptions, request: typeof fetch, timeoutMs: number): JWTVerifyGetKey {
  let resolver: JWTVerifyGetKey;
  if (typeof options.keys === 'function') resolver = options.keys;
  else if (options.keys) resolver = createLocalJWKSet(options.keys);
  else {
    if (!options.jwksUrl) throw new TypeError('Oathweave jwksUrl is required unless keys are given');
    const stale = options.jwksStaleIfErrorMs;
    if (stale !== undefined && !(typeof stale === 'number' && Number.isFinite(stale) && stale >= 0 && stale <= OATHWEAVE_JWKS_MAX_STALE_MS)) {
      throw new TypeError(`jwksStaleIfErrorMs must be 0-${OATHWEAVE_JWKS_MAX_STALE_MS}`);
    }
    for (const name of ['onJwksRefresh', 'onJwksError'] as const) {
      if (options[name] !== undefined && typeof options[name] !== 'function') throw new TypeError(`${name} must be a function`);
    }
    const transport = jwksTransport(request, options);
    resolver = createRemoteJWKSet(new URL(options.jwksUrl), {
      timeoutDuration: timeoutMs,
      cacheMaxAge: options.jwksCacheMaxAgeMs ?? 10 * 60_000,
      cooldownDuration: options.jwksCooldownMs ?? 30_000,
      [customFetch]: (url, init) => transport(url, { ...init, redirect: 'error' }),
    });
  }
  return async (header, token) => {
    try {
      return await resolver(header, token);
    } catch (error) {
      // An unknown kid is the token's problem (after jose's rotation refetch); anything else
      // (network, timeout, non-200, malformed JWKS) means the keys could not be obtained.
      if (error instanceof joseErrors.JWKSNoMatchingKey || error instanceof joseErrors.JWKSMultipleMatchingKeys) throw error;
      throw new KeySourceUnavailable('keys unavailable', { cause: error });
    }
  };
}

/** Map a jose or key-source failure onto a stable reason. */
export function mapVerifyError(error: unknown): OathweaveError {
  if (error instanceof KeySourceUnavailable) return new OathweaveError('jwks_unavailable', { cause: error.cause });
  if (error instanceof joseErrors.JWTExpired) return new OathweaveError('expired');
  if (error instanceof joseErrors.JWTClaimValidationFailed) {
    if (error.claim === 'nbf' || (error.claim === 'iat' && error.reason === 'check_failed')) return new OathweaveError('not_yet_valid');
    if (error.claim === 'iss') return new OathweaveError('invalid_issuer');
    if (error.claim === 'aud') return new OathweaveError('invalid_audience');
    return new OathweaveError('invalid_claims');
  }
  if (error instanceof joseErrors.JWKSNoMatchingKey) return new OathweaveError('unknown_key');
  if (error instanceof joseErrors.JWSSignatureVerificationFailed || error instanceof joseErrors.JWKSMultipleMatchingKeys) {
    return new OathweaveError('invalid_signature');
  }
  // JOSEAlgNotAllowed cannot occur: the header precheck already refused every algorithm but RS256.
  return new OathweaveError('malformed_token');
}

interface SessionCheck {
  expiresAt: number;
  displayName: Promise<string>;
  readonly sessionId: string;
  readonly subject: string;
}

const ACCEPT_VALUES: readonly AcceptPrincipal[] = ['user', 'service', 'any'];

/** Resolve `maxLifetimeSec` into one limit per principal kind. */
function lifetimeLimits(value: number | OathweaveLifetimeLimits | undefined): Required<OathweaveLifetimeLimits> {
  const limits = typeof value === 'object' && value !== null
    ? { user: value.user ?? OATHWEAVE_MAX_LIFETIME_SEC, service: value.service ?? OATHWEAVE_MAX_LIFETIME_SEC }
    : { user: value ?? OATHWEAVE_MAX_LIFETIME_SEC, service: value ?? OATHWEAVE_MAX_LIFETIME_SEC };
  for (const limit of [limits.user, limits.service]) {
    if (!(typeof limit === 'number' && limit > 0 && limit <= 86_400)) throw new TypeError('maxLifetimeSec must be 1-86400');
  }
  return limits;
}

/** Create a verifier. Throws a TypeError at startup when the configuration is unsafe. */
export function createOathweaveVerifier(options: OathweaveVerifierOptions): OathweaveVerifier {
  const issuers = options.issuer === undefined ? [] : typeof options.issuer === 'string' ? [options.issuer] : [...options.issuer];
  for (const issuer of issuers) assertOathweaveEndpoint(issuer, 'issuer', options);
  const nativeIssuers = nativeIssuerList(options.nativeIssuers, 'Oathweave nativeIssuers');
  const nativeIssuerAccept = options.nativeIssuerAccept ?? 'service';
  if (!ACCEPT_VALUES.includes(nativeIssuerAccept)) throw new TypeError("nativeIssuerAccept must be 'user', 'service' or 'any'");
  // Without an https issuer only native-issuer service tokens can verify; say so at startup.
  if (!issuers.length && !(nativeIssuers.length && options.accept === 'service' && nativeIssuerAccept === 'service')) {
    throw new TypeError("At least one Oathweave issuer is required, unless nativeIssuers are listed with accept: 'service'");
  }
  if (options.jwksUrl !== undefined) assertOathweaveEndpoint(options.jwksUrl, 'jwksUrl', options);
  if (options.userinfoUrl !== undefined) assertOathweaveEndpoint(options.userinfoUrl, 'userinfoUrl', options);
  if (typeof options.audience !== 'string' || !options.audience) throw new TypeError('Oathweave audience is required');
  const clockTolerance = options.clockToleranceSec ?? OATHWEAVE_DEFAULT_CLOCK_TOLERANCE_SEC;
  const lifetimes = lifetimeLimits(options.maxLifetimeSec);
  if (!(clockTolerance >= 0 && clockTolerance <= 300)) throw new TypeError('clockToleranceSec must be 0-300');
  const requireRoles = options.requireRoles ?? false;
  const clientIdClaim = options.clientIdClaim ?? 'either';
  if (typeof requireRoles !== 'boolean') throw new TypeError('requireRoles must be a boolean');
  if (!CLIENT_ID_CLAIMS.includes(clientIdClaim)) throw new TypeError("clientIdClaim must be 'clientId', 'client_id' or 'either'");

  const defaultAccept = options.accept ?? 'user';
  if (!ACCEPT_VALUES.includes(defaultAccept)) throw new TypeError("accept must be 'user', 'service' or 'any'");
  const timeoutMs = options.requestTimeoutMs ?? OATHWEAVE_REQUEST_TIMEOUT_MS;
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) throw new TypeError('requestTimeoutMs must be a positive number');
  // Read once: changing the options object later must not change what this verifier accepts.
  const { audience, userinfoUrl } = options;
  const request: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const keys = keySource(options, request, timeoutMs);
  const acceptedIssuers = [...issuers, ...nativeIssuers];
  const sessionTtl = options.sessionCacheTtlMs ?? OATHWEAVE_SESSION_CACHE_TTL_MS;
  const sessionMax = options.sessionCacheMax ?? OATHWEAVE_SESSION_CACHE_MAX;
  // An unbounded TTL would keep a signed-out session alive; an unbounded size would leak memory.
  if (!(Number.isFinite(sessionTtl) && sessionTtl >= 0)) throw new TypeError('sessionCacheTtlMs must be 0 or a positive number');
  if (!(Number.isInteger(sessionMax) && sessionMax >= 1)) throw new TypeError('sessionCacheMax must be a positive integer');

  // Holds only tokens whose signature verified, so garbage can neither fill it nor reach userinfo.
  const sessions = new Map<string, SessionCheck>();

  async function fetchDisplayName(token: string, subject: string): Promise<string> {
    let response: Response;
    // One deadline for the request and its body, so a slow body cannot outlast it.
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      response = await request(userinfoUrl as string, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        redirect: 'error',
        signal,
      });
    } catch (error) {
      throw new OathweaveError('identity_unavailable', { cause: error });
    }
    if (response.status === 401 || response.status === 403) throw new OathweaveError('session_inactive');
    if (!response.ok) throw new OathweaveError('identity_unavailable');
    let user: unknown;
    try {
      user = await readJsonBounded(response, OATHWEAVE_USERINFO_MAX_BYTES, { signal });
    } catch (error) {
      throw new OathweaveError('identity_unavailable', { cause: error });
    }
    if (!user || typeof user !== 'object' || (user as { sub?: unknown }).sub !== subject) throw new OathweaveError('subject_mismatch');
    const name = (user as { name?: unknown }).name;
    return typeof name === 'string' && name ? name : subject;
  }

  function sessionCheck(token: string, subject: string, sessionId: string): Promise<string> {
    const key = createHash('sha256').update(token).digest('hex');
    const startedAt = now();
    const current = sessions.get(key);
    if (current && startedAt < current.expiresAt) return current.displayName;
    sessions.delete(key);
    if (sessions.size >= sessionMax) {
      for (const [entryKey, entry] of sessions) if (entry.expiresAt <= startedAt) sessions.delete(entryKey);
      if (sessions.size >= sessionMax) sessions.delete(sessions.keys().next().value as string);
    }
    // Concurrent callers share one in-flight request; the TTL runs from when it started.
    const check: SessionCheck = { expiresAt: startedAt + sessionTtl, displayName: fetchDisplayName(token, subject), sessionId, subject };
    check.displayName.catch(() => {
      check.expiresAt = Math.min(check.expiresAt, now() + OATHWEAVE_FAILED_CHECK_TTL_MS);
    });
    sessions.set(key, check);
    return check.displayName;
  }

  async function verify(token: string, verifyOptions: VerifyOptions = {}): Promise<OathweavePrincipal> {
    if (typeof token !== 'string' || !token) throw new OathweaveError('missing_token');
    if (token.length > OATHWEAVE_MAX_TOKEN_LENGTH || token.split('.').length !== 3) throw new OathweaveError('malformed_token');
    let alg: unknown;
    try {
      alg = decodeProtectedHeader(token).alg;
    } catch {
      throw new OathweaveError('malformed_token');
    }
    // Refuse `none`, HMAC and every other algorithm before any key lookup.
    if (alg !== 'RS256') throw new OathweaveError('algorithm_not_allowed');

    let verified: Awaited<ReturnType<typeof jwtVerify>>;
    try {
      verified = await jwtVerify(token, keys, {
        algorithms: ['RS256'],
        crit: accessTokenCriticalHeaders,
        issuer: acceptedIssuers,
        audience,
        requiredClaims: ['sub', 'iat', 'exp', 'jti'],
        // The per-kind limit is checked on `exp - iat` below, which also bounds the age.
        maxTokenAge: Math.max(lifetimes.user, lifetimes.service),
        clockTolerance,
        currentDate: new Date(now()),
      });
    } catch (error) {
      throw mapVerifyError(error);
    }
    // jose accepts an audience array that contains ours; Oathweave issues exactly one audience.
    if (verified.payload.aud !== audience) throw new OathweaveError('invalid_audience');

    const payload = expandAccessTokenGrants(verified.payload, verified.protectedHeader);
    const principal = principalFromClaims(payload, {
      accept: verifyOptions.accept ?? defaultAccept,
      maxLifetimeSec: lifetimes,
      requireRoles,
      clientIdClaim,
    });
    // A native issuer signs only the principals it was configured for.
    if (nativeIssuers.includes(principal.issuer) && nativeIssuerAccept !== 'any' && nativeIssuerAccept !== principal.kind) {
      throw new OathweaveError('invalid_issuer');
    }
    if (principal.kind === 'user' && userinfoUrl) {
      const displayName = await sessionCheck(token, principal.subject, principal.sessionId);
      return { ...principal, displayName, sessionChecked: true };
    }
    return principal;
  }

  return {
    issuers,
    nativeIssuers,
    audience,
    verify,
    verifyUser: token => verify(token, { accept: 'user' }) as Promise<OathweaveUserPrincipal>,
    verifyService: token => verify(token, { accept: 'service' }) as Promise<OathweaveServicePrincipal>,
    async verifyAuthorization(header, verifyOptions) {
      const token = parseBearerToken(header);
      if (token === undefined) throw new OathweaveError('missing_token');
      return verify(token, verifyOptions);
    },
    clearSessionCache: () => sessions.clear(),
    invalidateSession: sessionId => dropSessions(entry => entry.sessionId === sessionId),
    invalidateSubject: subject => dropSessions(entry => entry.subject === subject),
  };

  function dropSessions(matches: (entry: SessionCheck) => boolean): number {
    let dropped = 0;
    for (const [key, entry] of sessions) {
      if (matches(entry)) { sessions.delete(key); dropped++; }
    }
    return dropped;
  }
}
