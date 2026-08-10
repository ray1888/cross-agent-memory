import { z } from "zod";

export const backupScopeSchema = z.enum(["local", "hub"]);
export type BackupScope = z.infer<typeof backupScopeSchema>;

export const backupResourceSchema = z.object({
  kind: z.enum(["vestige", "sqlite", "file"]),
  source: z.string().min(1),
  exact: z.string().min(1),
  logical: z.string().min(1).optional(),
}).strict();
export type BackupResource = z.infer<typeof backupResourceSchema>;

export const backupFileSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
}).strict();

export const backupManifestSchema = z.object({
  format: z.literal("cross-agent-memory-backup-v1"),
  id: z.string().min(1),
  created_at: z.string().datetime(),
  scope: backupScopeSchema,
  instance_id: z.string().min(1),
  consistency: z.literal("sqlite-online-snapshot"),
  contents: z.object({ exact: z.literal(true), logical: z.literal(true) }).strict(),
  resources: z.array(backupResourceSchema),
  files: z.array(backupFileSchema),
  excludes: z.array(z.string()),
  hub_restore_invalidates: z.array(z.enum(["sessions", "pats", "unused_invites"])),
}).strict();
export type BackupManifest = z.infer<typeof backupManifestSchema>;

export const backupCatalogEntrySchema = z.object({
  id: z.string().min(1),
  created_at: z.string().datetime(),
  scope: backupScopeSchema,
  instance_id: z.string().min(1),
  artifact: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
  snapshot_verified: z.boolean(),
  upload_verified: z.boolean().optional(),
  restore_drill_passed: z.boolean().optional(),
  remote_path: z.string().optional(),
}).strict();
export type BackupCatalogEntry = z.infer<typeof backupCatalogEntrySchema>;

export const backupCatalogSchema = z.object({
  format: z.literal("cross-agent-memory-backup-catalog-v1"),
  entries: z.array(backupCatalogEntrySchema),
}).strict();
export type BackupCatalog = z.infer<typeof backupCatalogSchema>;

export type RetentionPolicy = { daily: number; weekly: number; monthly: number };
export const defaultRetention: RetentionPolicy = { daily: 14, weekly: 8, monthly: 6 };

