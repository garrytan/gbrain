/** Shapes that credential custody writes to disk. Fields are frozen by the custody contract; none holds a secret in clear. */

export const CREDENTIAL_TYPES = ['ssh_private_key', 'secret_file', 'rclone_config', 'vault_ref', 'harness_grant'] as const;
export type CredentialType = (typeof CREDENTIAL_TYPES)[number];
/** The types that carry bytes; the other two only point at a sign-in that something else owns. */
export const FILE_TYPES: ReadonlySet<CredentialType> = new Set(['ssh_private_key', 'secret_file', 'rclone_config']);

export const CREDENTIAL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const VERSION_ID = /^cu_[0-9a-f]{16}$/;
export const BUNDLE_ID = /^cb_[0-9a-f]{16}$/;
/** For values read from a file: `test` alone would turn a missing value into the text `null`. */
export const isText = (pattern: RegExp, value: unknown): value is string => typeof value === 'string' && pattern.test(value);

export interface Origin {
  status: 'local' | 'unverified' | 'own_receipt' | 'bundle_hash' | 'fingerprint' | 'owner_checked';
  bundle_id: string | null;
  bundle_sha256: string | null;
  source_origin_id: string | null;
  bundle_created_at: string | null;
  at: string;
}

export interface SourceStat { ino: string; size: number; mtime_ns: string; ctime_ns: string }

export interface VersionRecord {
  id: string;
  version_id: string;
  type: CredentialType;
  size: number;
  created_at: string;
  updated_at: string;
  /** Always null while the copy is unverified: showing it would hand over the value the owner must bring. */
  public_fingerprint: string | null;
  ssh_passphrase_protected: boolean | null;
  /** Of the encrypted file, never of the content: a content digest would confirm a guess at a short secret. */
  sealed_sha256: string;
  source_stat: SourceStat | null;
  source_path: string | null;
  described_path: string | null;
  role: 'current' | 'previous';
  contested: boolean;
  excluded: boolean;
  origin: Origin;
}

/** `previous` is newest first. */
export interface IndexEntry { id: string; current: VersionRecord; previous: VersionRecord[] }

/** `size` and `match` are of the content without its final line endings; `match_key` names the key that made `match`. */
export interface NeverReadable { id: string | null; path: string | null; ino: string | null; birthtime_ns: string | null; size: number; match: string; match_key: string }

export interface ChangeFile { staged: string | null; target: string; old_sha256: string | null; new_sha256: string | null }
export interface PendingChange { op: string; kind: string; files: ChangeFile[] }

export interface Receipt {
  destination: string;
  state: 'exported' | 'uploaded';
  recovery_id: string;
  bundle_id: string;
  bundle_sha256: string;
  object: string | null;
  at: string;
  /** version id to the digest of its encrypted file */
  versions: Record<string, string>;
}

export interface CustodyState {
  version: 1;
  recovery: {
    recovery_id: string;
    recipient: string;
    auth_key_sealed_b64: string;
    check: string;
    confirmed_at: string | null;
    written_to: string | null;
    restore_proofs: Array<{ recovery_id: string; destination: string; bundle_id: string; at: string }>;
    known_key_files: Array<{ path: string; recovery_id: string }>;
  };
  machine_key: { id: string; recipient: string; path: string };
  origin_id: string;
  /** Null for the usual folder beside this record, so a moved home still works. */
  creds_dir: string | null;
  /** The folder of `--write-files` while it is being filled. What a crash leaves in it is deleted by the next command. */
  readable_pending: { /** Which home wrote them. In a copy of that home they are not this one's to delete. */ home: string; folder: string; /** Which folder that was, so that another one in its place is left alone. */ made: string; files: Array<{ id: string; version_id: string; /** Shows that a file at that name is the one that the restore made. Null until all of them are complete, and none has a name before that. */ made: string | null }>; /** Someone changed what is left, so gbrain keeps it. */ changed: boolean } | null;
  /** Stores moved aside whose whole content was stored here again. They never count as waiting again, whatever is dropped later. */
  settled_sets: string[];
  managed_inventory: 'known' | 'unknown';
  never_readable: NeverReadable[];
  /** Ordinary files whose exact bytes equal a tiny credential, freed one at a time by a person. */
  managed_ok: Array<{ path: string; match: string; match_key: string }>;
  /** Newest first. Each key change adds one; an older one stays only while a row still needs it. */
  match_keys: Array<{ id: string; sealed_b64: string }>;
  auto_backup: boolean;
  credentials: IndexEntry[];
  unverified: VersionRecord[];
  drafts: Array<{ draft_id: string; id: string; base_version_id: string | null; machine_key_id: string; sealed_sha256: string; at: string }>;
  accepting: Array<{ id: string; version_id: string; origin: Origin; policy_mode: string; reviewed_grants: string[]; described_path: string | null; precheck_stat: SourceStat | null }>;
  pending_bundles: Array<{ bundle_id: string; recovery_id: string | null; sha256: string; at: string }>;
  applying: PendingChange | null;
  live_pending: Array<{ id: string; version_id: string; opened_version_id: string | null; peer_paths: string[] }>;
  keys_still_needed: Array<{ key_id: string; path: string | null; for: string[] }>;
  receipts: Receipt[];
}
