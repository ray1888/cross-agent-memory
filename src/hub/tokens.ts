import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export type TokenKind = "invite" | "session" | "pat";

export function issueToken(kind: TokenKind): string {
  return `cam_${kind}_${randomBytes(32).toString("base64url")}`;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function tokenLooksValid(token: string, kind: TokenKind): boolean {
  const prefix = `cam_${kind}_`;
  if (!token.startsWith(prefix)) return false;
  const value = token.slice(prefix.length);
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function equalTokenHash(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
