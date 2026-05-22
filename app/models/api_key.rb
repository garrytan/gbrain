# frozen_string_literal: true

# Per-user API key for MCP and CLI authentication.
#
# ─── Security Model ──────────────────────────────────────
#
#   Token storage: SHA-256 digest only (raw token shown once on creation)
#   Lookup: Bearer token → SHA-256(token) → find_by(token_digest:)
#   Scopes: space-separated string ("read", "read write")
#   Revocation: set revoked_at (token becomes inaccessible)
#
# ─── Usage ────────────────────────────────────────────────
#
#   # Create (raw token visible only here)
#   key = ApiKey.create_for_user!(user, name: "Claude Code", scopes: "read write")
#   key.raw_token  # => "glk_abc123..."  (save this, it's not stored)
#
#   # Authenticate
#   key = ApiKey.authenticate("glk_abc123...")
#   key.user       # => the admin user
#   key.scopes_array  # => ["read", "write"]
#
# == Data Documentation ==
#
# Columns:
#   id            bigint    PK
#   user_id       bigint    FK → users. The admin who owns this key.
#   token_digest  string    SHA-256 hex digest of the raw token. Unique index.
#   name          string    Human label ("Claude Code", "CI deploy key").
#   scopes        string    Space-separated scope list. Default "read write".
#   last_used_at  datetime  Updated on each authenticated request.
#   revoked_at    datetime  Set to revoke; nil = active.
#   created_at    datetime
#   updated_at    datetime
#
# Status lifecycle: active (revoked_at nil) → revoked (revoked_at set).
# No other statuses. Revocation is permanent.
#
# JSONB columns: none.
#
# Quirks:
#   - Raw token is only available via raw_token accessor immediately after create_for_user!.
#     It is never stored in the database. The token_digest is the only persisted form.
#   - Token prefix: "glk_" followed by 32 bytes of urlsafe_base64.
#   - Scopes are a single string, not an array column. Split on whitespace.
#
class ApiKey < ApplicationRecord
  # Every scope a key may carry. `read`/`write` gate the MCP tool surface;
  # `change_sets:read`/`change_sets:write` gate Api::ChangeSetsController.
  # A scope outside this set is almost always a typo (it silently makes
  # the key useless until first call) — validate against it at mint time.
  VALID_SCOPES = %w[read write change_sets:read change_sets:write].freeze

  belongs_to :user

  validates :name, presence: true
  validates :scopes, presence: true
  validates :token_digest, presence: true, uniqueness: true

  scope :active, -> { where(revoked_at: nil) }

  # Raw token is only available immediately after creation
  attr_accessor :raw_token

  def accessible?
    revoked_at.nil?
  end

  def scopes_array
    (scopes || "").split
  end

  def revoke!
    update!(revoked_at: Time.current)
  end

  # Create a new API key for a user. Returns the key with raw_token set.
  def self.create_for_user!(user, name:, scopes: "read write")
    raw_token = "glk_#{SecureRandom.urlsafe_base64(32)}"
    key = create!(
      user: user,
      name: name,
      scopes: scopes,
      token_digest: Digest::SHA256.hexdigest(raw_token)
    )
    key.raw_token = raw_token
    key
  end

  # Authenticate a raw token. Returns the ApiKey or nil.
  def self.authenticate(raw_token)
    return nil unless raw_token.present?
    digest = Digest::SHA256.hexdigest(raw_token)
    active.find_by(token_digest: digest)
  end
end
