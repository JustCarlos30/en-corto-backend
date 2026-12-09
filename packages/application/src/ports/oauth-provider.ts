import type { ConnectionProvider } from "./connection-store.js";
import type { SkillSpec } from "./planner.js";

export interface OAuthProvider {
  provider: ConnectionProvider;
  scopes: readonly string[];
  authorizeUrl(input: { state: string; challenge: string }): string;
  exchange(
    code: string,
    verifier: string,
  ): Promise<{ refreshToken: string; accessToken: string; scopes: string[] }>;
  account(accessToken: string): Promise<string>;
  refresh(
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken?: string } | "invalid">;
  revoke(token: string): Promise<boolean>;
}

/** Una fuente conectada que el asistente puede consultar (solo lectura). */
export type ConnectedSkill = {
  spec: SkillSpec;
  run(args: unknown): Promise<string>;
};
