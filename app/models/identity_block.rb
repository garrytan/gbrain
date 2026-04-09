# Admin-editable name/email blocklist — checked on registration and name update.
#
# ═══ Enforcement flow ═══
#
#   User creates account or updates name
#       │
#       ▼
#   IdentityBlockEnforcer service
#       │
#       ▼
#   IdentityBlock.match_user(user)
#       │
#       ├── cache hit? ──▶ parse cached { emails: Set[...], names: [...] }
#       │                       │
#       │                       ├── email match? ──▶ return [IdentityBlock, ...]
#       │                       ├── name match? ──▶ return [IdentityBlock, ...]
#       │                       └── no match ──▶ return []
#       │
#       └── cache miss? ──▶ DB query → cache → repeat
#       │
#       └── ANY exception? ──▶ return [] (FAIL OPEN)
#
# On match: user is blocked, device is blocked, IP is added to blocklist.
# During screening: affinity score set to 0, LLM call skipped.
#
class IdentityBlock < ApplicationRecord
  # == Data Documentation ==
  # Blocks a specific identity (email, phone, etc.) from the platform.
  #
  # == Key Columns ==
  # value: string.
  # block_type: integer.
  # reason: text (nullable).
  # blocked_by_id: integer.

  CACHE_KEY = "identity_blocks/cached_lists".freeze
  CACHE_TTL = 1.minute

  belongs_to :blocked_by, class_name: "User"

  enum :block_type, { name_block: 0, email_block: 1 }

  validates :value, presence: true
  validates :value, uniqueness: { scope: :block_type, case_sensitive: false,
    message: "already has an entry for this block type" }

  before_validation :normalize_value
  after_commit :bust_cache!

  scope :admin_list, -> { includes(:blocked_by).order(created_at: :desc) }

  # ─── Primary API ───────────────────────────────────────────
  # Returns array of IdentityBlock records that match the user.
  # Fail-open: any exception → [] (registration stays up).
  def self.match_user(user)
    return [] if user.blank?

    data = cached_lists
    matched_ids = []

    # Email: exact + canonical case-insensitive match
    if user.email_address.present?
      email_down = user.email_address.downcase
      if (block_id = data[:emails][email_down])
        matched_ids << block_id
      end
      # Canonical check: catches plus/dot variants (e.g., user+tag@gmail.com → user@gmail.com)
      # Always check canonical hash — a block on "g.a.r.r.y@gmail.com" canonicalizes to
      # "garry@gmail.com" which won't be in the exact-match hash
      canonical = User.canonicalize_email(user.email_address)
      if (block_id = data[:canonical_emails][canonical])
        matched_ids << block_id
      end
    end

    # Name: case-insensitive contains match
    if user.name.present?
      user_name_down = user.name.downcase
      data[:names].each do |name_down, block_id|
        matched_ids << block_id if user_name_down.include?(name_down)
      end
    end

    return [] if matched_ids.empty?
    where(id: matched_ids).to_a
  rescue => e
    Rails.logger.error("[IdentityBlock] match_user failed for user ##{user&.id}: #{e.class}: #{e.message}")
    [] # FAIL OPEN
  end

  # ─── Scanning ────────────────────────────────────────────
  # Scans non-blocked users against all identity blocks.
  # Informational only — does NOT auto-block. Returns match data for admin review.
  def self.scan_users(limit: nil, output: $stdout)
    if none?
      output.puts "No identity blocks found."
      return []
    end

    output.puts "Scanning against #{count} identity block(s)..."

    scope = User.where(blocked_at: nil).order(:id)
    scope = scope.limit(limit) if limit
    total = scope.count
    processed = 0
    matches = []

    scope.find_each(batch_size: 500) do |user|
      matched = match_user(user)
      if matched.any?
        matches << {
          user_id: user.id, email: user.email_address, name: user.name,
          matched_blocks: matched.map { |b| { id: b.id, type: b.block_type, value: b.value } }
        }
      end
      processed += 1
      output.puts "  Progress: #{processed}/#{total} users scanned, #{matches.size} matches found" if (processed % 500).zero?
    end

    output.puts "Scan complete: #{processed} users scanned, #{matches.size} matches found."
    if matches.any?
      output.puts "\n═══ Identity Block Matches ═══\n\n"
      matches.each do |m|
        blocks_desc = m[:matched_blocks].map { |b| "#{b[:type]}: #{b[:value]}" }.join(", ")
        output.puts "  User ##{m[:user_id]} (#{m[:email]}) — #{m[:name] || 'no name'}"
        output.puts "    Matched: #{blocks_desc}\n\n"
      end
    end

    matches
  end

  # ─── Cache management ─────────────────────────────────────

  def self.bust_cache!
    Rails.cache.delete(CACHE_KEY)
  end

  # ─── Private ───────────────────────────────────────────────

  def self.cached_lists
    Rails.cache.fetch(CACHE_KEY, expires_in: CACHE_TTL) do
      emails_hash = {}
      canonical_emails_hash = {}
      names_array = []

      find_each do |block|
        if block.email_block?
          emails_hash[block.value.downcase] = block.id
          canonical = User.canonicalize_email(block.value)
          canonical_emails_hash[canonical] = block.id if canonical
        else
          names_array << [block.value.downcase, block.id]
        end
      end

      { emails: emails_hash, canonical_emails: canonical_emails_hash, names: names_array }
    end
  end
  private_class_method :cached_lists

  private

  def normalize_value
    self.value = value&.strip&.downcase
  end

  def bust_cache!
    self.class.bust_cache!
  end
end
