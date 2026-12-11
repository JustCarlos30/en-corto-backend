// Solicitud de acceso de negocio persistida y parámetros de retención.
export type LoginRequest = {
  _id: string;
  businessId: string;
  mode: "preview" | "live";
  operatorId: string;
  messageKey: string;
  minute: number;
  status: "queued" | "processing" | "issued" | "active" | "revoked";
  createdAt: Date;
  // Optional on persisted legacy requests; populated by every new transition.
  updatedAt?: Date;
  claimedAt?: Date;
  revokedAt?: Date;
  linkHash?: string;
  linkExpiresAt?: Date;
  sessionHash?: string;
  sessionExpiresAt?: Date;
  authenticatedAt?: Date;
  grantId?: string;
  /** `sub` de Google que abrió esta sesión web (ADR 0020). */
  webIdentity?: string;
  purgeAt: Date;
};

export type AuthScope = { businessId: string; mode: "preview" | "live" };

export const CLAIM_MS = 300_000;
// Keep deduplication/rate-limit keys beyond credential expiry and TTL monitor lag.
export const RETENTION_MS = 86_400_000;
export const timeoutMS = 2_000;
export const writeOptions = {
  timeoutMS,
  writeConcern: { w: "majority" as const },
};

export function validExpiry(
  now: Date,
  expiresAt: Date,
  maximum: number,
): boolean {
  const lifetime = expiresAt.getTime() - now.getTime();
  return lifetime > 0 && lifetime <= maximum;
}
