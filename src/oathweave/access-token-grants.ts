import { gunzipSync } from 'node:zlib';
import type { JWTPayload, ProtectedHeaderParameters } from 'jose';
import { OathweaveError } from './errors.js';

const GRANTS_HEADER = 'hive_grants';
const MAX_GRANTS_BYTES = 1024 * 1024;
export const accessTokenCriticalHeaders = { [GRANTS_HEADER]: true };

/** The issuer may compress roles and permissions. The critical header keeps older verifiers fail-closed. */
export function expandAccessTokenGrants(payload: JWTPayload, header: ProtectedHeaderParameters): JWTPayload {
  const { [GRANTS_HEADER]: packed, ...claims } = payload;
  if (packed === undefined && header[GRANTS_HEADER] === undefined) return payload;
  if (header[GRANTS_HEADER] !== 'gzip-v1' || !header.crit?.includes(GRANTS_HEADER) ||
      typeof packed !== 'string' || !/^[A-Za-z0-9_-]+$/.test(packed) ||
      claims['roles'] !== undefined || claims['permissions'] !== undefined) throw new OathweaveError('invalid_claims');
  try {
    const grants = JSON.parse(gunzipSync(Buffer.from(packed, 'base64url'), { maxOutputLength: MAX_GRANTS_BYTES }).toString('utf8')) as
      { roles?: unknown; permissions?: unknown } | null;
    const strings = (items: unknown): items is string[] => Array.isArray(items) && items.every((item) => typeof item === 'string');
    if (!strings(grants?.roles) || !strings(grants?.permissions)) throw new OathweaveError('invalid_claims');
    return { ...claims, roles: grants.roles, permissions: grants.permissions };
  } catch (cause) {
    throw new OathweaveError('invalid_claims', { cause });
  }
}
