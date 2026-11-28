/** Pure claim checks and principal extraction for verified Oathweave access tokens. */
import type { JWTPayload } from 'jose';
import { OathweaveError } from './errors.js';

export type PrincipalKind = 'user' | 'service';
/** Which principals a verifier or route accepts. */
export type AcceptPrincipal = PrincipalKind | 'any';

interface PrincipalBase {
  readonly kind: PrincipalKind;
  readonly subject: string;
  /** The issuer that signed this token (one of the configured issuers). */
  readonly issuer: string;
  readonly clientId: string;
  /** The token's `jti`. */
  readonly tokenId: string;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  /** From the space-separated `scope` claim (or an `scp` array). */
  readonly scopes: readonly string[];
  /** Epoch seconds. */
  readonly issuedAt: number;
  /** Epoch seconds. Streams must close by this time. */
  readonly expiresAt: number;
  /**
   * Who acts for the subject, from the RFC 8693 `act` claim of a delegated (token-exchange)
   * token: `actor.subject` acts now, `actor.actor` is the prior actor. Absent on a token its
   * client uses for itself.
   */
  readonly actor?: OathweaveActor;
  /** All verified claims, for product-specific fields. */
  readonly claims: Readonly<JWTPayload>;
}

/** One link of a delegated token's actor chain (RFC 8693 §4.1 `act`). */
export interface OathweaveActor {
  /** The actor's `sub`: for Oathweave delegations, the acting client's ID. */
  readonly subject: string;
  /** The actor's `client_id`, when the claim names one. */
  readonly clientId: string | undefined;
  /** The prior actor (`act.act`), if any. */
  readonly actor: OathweaveActor | undefined;
}

/** The longest actor chain accepted. Oathweave issues at most two links. */
export const OATHWEAVE_MAX_ACTOR_DEPTH = 5;

/** A person, signed in through a client, with an Oathweave session. */
export interface OathweaveUserPrincipal extends PrincipalBase {
  readonly kind: 'user';
  readonly sessionId: string;
  /** From userinfo `name` when the session was checked online, else token `name`, `username` or the subject. */
  readonly displayName: string;
  /** When the person last proved their identity (epoch seconds). Undefined means unknown, never recent. */
  readonly authTime: number | undefined;
  /** True when the session was confirmed active against userinfo for this call. */
  readonly sessionChecked: boolean;
}

/** A machine client (client_credentials): its subject is its client ID, and it has no session. */
export interface OathweaveServicePrincipal extends PrincipalBase {
  readonly kind: 'service';
}

export type OathweavePrincipal = OathweaveUserPrincipal | OathweaveServicePrincipal;

/** Oathweave access tokens live at most fifteen minutes. */
export const OATHWEAVE_MAX_LIFETIME_SEC = 900;

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Which claim names carry the client ID: Oathweave's `clientId`, RFC 9068 `client_id`, or
 * `either` (the default).
 */
export type ClientIdClaim = 'clientId' | 'client_id' | 'either';

export const CLIENT_ID_CLAIMS: readonly ClientIdClaim[] = ['clientId', 'client_id', 'either'];

/**
 * The client claim: Oathweave's `clientId`, or RFC 9068 `client_id`. Both present must agree,
 * whichever name is accepted. With `clientId` or `client_id`, only that claim supplies the value.
 */
export function clientIdOf(payload: JWTPayload, claim: ClientIdClaim = 'either'): string | undefined {
  const camel = payload['clientId'];
  const snake = payload['client_id'];
  if (camel !== undefined && snake !== undefined && camel !== snake) return undefined;
  const value = claim === 'clientId' ? camel : claim === 'client_id' ? snake : camel ?? snake;
  return typeof value === 'string' ? value : undefined;
}

/** Scopes from `scope` (space-separated) or `scp` (array or string), de-duplicated. */
export function extractScopes(payload: JWTPayload): string[] {
  const raw = payload['scope'] ?? payload['scp'];
  const list = typeof raw === 'string' ? raw.split(/\s+/) : stringArray(raw) ? raw : [];
  return [...new Set(list.map(item => item.trim()).filter(Boolean))];
}

/**
 * Roles; an absent claim is no roles, or invalid when `required` is true. A present claim that
 * is not a string array is invalid.
 */
export function extractRoles(payload: JWTPayload, required = false): string[] | undefined {
  const roles = payload['roles'];
  if (roles === undefined) return required ? undefined : [];
  return stringArray(roles) ? [...roles] : undefined;
}

/** A service token is one whose client ID equals its subject. */
export function principalKindOf(payload: JWTPayload, claim: ClientIdClaim = 'either'): PrincipalKind {
  const clientId = clientIdOf(payload, claim);
  return clientId !== undefined && clientId === payload.sub ? 'service' : 'user';
}

/**
 * The actor chain of an `act` claim: undefined when there is none, null when the claim is
 * present but malformed (not an object with a non-empty string `sub`, a non-string `client_id`,
 * or deeper than `OATHWEAVE_MAX_ACTOR_DEPTH`). Other members of the claim are ignored.
 */
export function actorFromClaims(value: unknown, depth = 1): OathweaveActor | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > OATHWEAVE_MAX_ACTOR_DEPTH) return null;
  const claim = value as Record<string, unknown>;
  const clientId = claim['client_id'];
  if (!nonEmpty(claim['sub']) || (clientId !== undefined && !nonEmpty(clientId))) return null;
  const prior = actorFromClaims(claim['act'], depth + 1);
  if (prior === null) return null;
  return { subject: claim['sub'], clientId: clientId as string | undefined, actor: prior };
}

function validAuthTime(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** A lifetime limit in seconds for each principal kind. */
export interface OathweaveLifetimeLimits {
  readonly user?: number;
  readonly service?: number;
}

export interface ClaimPolicy {
  readonly accept: AcceptPrincipal;
  /**
   * Largest allowed `exp - iat`, in seconds: one limit for every token, or one per principal
   * kind. A kind missing from the object gets `OATHWEAVE_MAX_LIFETIME_SEC` (900).
   */
  readonly maxLifetimeSec: number | OathweaveLifetimeLimits;
  /** Refuse a token without a `roles` claim. Defaults to false: an absent claim is no roles. */
  readonly requireRoles?: boolean;
  /** Which claim names supply the client ID. Defaults to `either`. */
  readonly clientIdClaim?: ClientIdClaim;
}

/**
 * Check the Oathweave claim rules on a payload whose signature, issuer, audience and time
 * claims jose already verified, and build the principal (without session data).
 *
 * Users: `actorType` USER, a session, a client that is not the subject.
 * Services: subject equals client ID, `actorType` SERVICE_ACCOUNT, `token_type` access, no session.
 * Both: `jti`, string-array `permissions`, `exp - iat` within the lifetime limit, and an `act`
 * claim, when present, that `actorFromClaims` can read (it becomes `actor`).
 */
export function principalFromClaims(payload: JWTPayload, policy: ClaimPolicy): OathweavePrincipal {
  const { iat, exp, sub, jti, iss } = payload;
  const clientIdClaim = policy.clientIdClaim ?? 'either';
  const kind = principalKindOf(payload, clientIdClaim);
  const maxLifetimeSec = typeof policy.maxLifetimeSec === 'number' ? policy.maxLifetimeSec : policy.maxLifetimeSec[kind] ?? OATHWEAVE_MAX_LIFETIME_SEC;
  if (typeof iat !== 'number' || typeof exp !== 'number' || exp <= iat || exp - iat > maxLifetimeSec) {
    throw new OathweaveError('invalid_lifetime');
  }
  if (!nonEmpty(sub) || !nonEmpty(jti) || !nonEmpty(iss)) throw new OathweaveError('invalid_claims');
  const permissions = payload['permissions'];
  const roles = extractRoles(payload, policy.requireRoles ?? false);
  const clientId = clientIdOf(payload, clientIdClaim);
  const actor = actorFromClaims(payload['act']);
  if (!stringArray(permissions) || roles === undefined || clientId === undefined || actor === null) throw new OathweaveError('invalid_claims');

  if (policy.accept !== 'any' && policy.accept !== kind) throw new OathweaveError('wrong_principal_kind', { details: { kind } });

  const base = {
    subject: sub,
    issuer: iss,
    clientId,
    tokenId: jti,
    roles,
    permissions: [...permissions],
    scopes: extractScopes(payload),
    issuedAt: iat,
    expiresAt: exp,
    ...(actor ? { actor } : {}),
    claims: payload,
  };

  if (kind === 'service') {
    if (payload['actorType'] !== 'SERVICE_ACCOUNT' || payload['token_type'] !== 'access' || payload['sessionId'] !== undefined) {
      throw new OathweaveError('invalid_claims');
    }
    return { kind, ...base };
  }

  const sessionId = payload['sessionId'];
  if (payload['actorType'] !== 'USER' || !nonEmpty(sessionId) || !nonEmpty(clientId)) throw new OathweaveError('invalid_claims');
  const name = payload['name'] ?? payload['username'];
  return {
    kind,
    ...base,
    sessionId,
    displayName: nonEmpty(name) ? name : sub,
    authTime: validAuthTime(payload['auth_time']),
    sessionChecked: false,
  };
}
