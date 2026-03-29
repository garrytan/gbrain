# Device blocklist / allowlist — enforced at the Rack layer via Rack::Attack.
#
# ═══ Block check flow ═══
#
#   device_id (from signed cookie)
#       │
#       ▼
#   match_block(device_id)
#       │
#       ├── cache hit? ──▶ parse cached { allows: Set[...], blocks: { uuid => BlockMatch } }
#       │                       │
#       │                       ├── allowlist match? ──▶ return nil (not blocked)
#       │                       │
#       │                       └── blocklist match? ──▶ return BlockMatch
#       │
#       └── cache miss? ──▶ DB query → cache → repeat
#       │
#       └── ANY exception? ──▶ return nil (FAIL OPEN)
#
# O(1) lookups via Set/Hash (UUIDs are exact-match, no CIDR containment).
# Zero DB queries on blocked requests once cache is warm.
#
class DeviceBlock < ApplicationRecord
  # == Data Documentation ==
  # Blocked device fingerprint. Prevents blocked devices from accessing the platform.
  #
  # == Key Columns ==
  # device_id: uuid.
  # block_type: integer.
  # reason: text (nullable).
  # blocked_by_id: integer.
  # expires_at: datetime (nullable).
  # blocked_user_id: integer (nullable).

  # Lightweight struct returned by match_block — carries just enough
  # info for logging and hit counting without loading an AR record.
  BlockMatch = Data.define(:id, :device_id)

  CACHE_KEY = "device_blocks/active_lists".freeze
  CACHE_TTL = 1.minute

  UUID_FORMAT = /\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/i

  belongs_to :blocked_by, class_name: "User"
  belongs_to :blocked_user, class_name: "User", optional: true

  enum :block_type, { block: 0, allow: 1 }

  validates :device_id, presence: true,
    format: { with: UUID_FORMAT, message: "must be a valid UUID" }
  validates :device_id, uniqueness: { scope: :block_type, message: "already has an entry for this block type" }

  after_commit :bust_cache!

  scope :active, -> { where(expires_at: nil).or(where(expires_at: Time.current..)) }
  scope :blocks, -> { block.active }
  scope :allows, -> { allow.active }
  scope :admin_list, -> { includes(:blocked_by).order(block_type: :asc, created_at: :desc) }

  # ─── Primary API ───────────────────────────────────────────
  # Returns BlockMatch if device is blocked, nil otherwise.
  # Fail-open: any exception → nil (site stays up).
  def self.match_block(device_id)
    return nil if device_id.blank?

    data = cached_lists

    # Allowlist wins — O(1) Set lookup
    return nil if data[:allows].include?(device_id)

    # Check blocklist — O(1) Hash lookup
    data[:blocks][device_id]
  rescue => e
    Rails.logger.error("[DeviceBlock] match_block failed for #{device_id&.first(8)}...: #{e.class}: #{e.message}")
    nil # FAIL OPEN
  end

  def self.blocked?(device_id)
    match_block(device_id).present?
  end

  # ─── Affected users (batch query) ─────────────────────────
  # Find users whose devices match given block IDs.
  # Joins via device_fingerprints + device_sightings.
  # Returns { block_id => [User, ...] }.
  def self.affected_users_by_block(block_ids)
    return {} if block_ids.blank?

    sql = sanitize_sql_array([<<~SQL, block_ids])
      SELECT DISTINCT device_blocks.id AS block_id, device_sightings.user_id
      FROM device_blocks
      INNER JOIN device_fingerprints ON device_fingerprints.device_id = device_blocks.device_id
      INNER JOIN device_sightings ON device_sightings.device_fingerprint_id = device_fingerprints.id
      WHERE device_blocks.id IN (?)
    SQL
    rows = connection.select_all(sql)
    user_ids = rows.map { |r| r["user_id"] }.uniq
    users_by_id = User.where(id: user_ids).includes(:membership).index_by(&:id)

    rows.each_with_object(Hash.new { |h, k| h[k] = [] }) do |row, h|
      user = users_by_id[row["user_id"]]
      h[row["block_id"]] << user if user
    end
  end

  # ─── Cache management ─────────────────────────────────────

  def self.bust_cache!
    Rails.cache.delete(CACHE_KEY)
  end

  # ─── Private ───────────────────────────────────────────────

  def self.cached_lists
    Rails.cache.fetch(CACHE_KEY, expires_in: CACHE_TTL) do
      allows_set = Set.new(allow.active.pluck(:device_id))
      blocks_hash = block.active.pluck(:id, :device_id).each_with_object({}) do |(id, did), h|
        h[did] = BlockMatch.new(id: id, device_id: did)
      end
      { allows: allows_set, blocks: blocks_hash }
    end
  end
  private_class_method :cached_lists

  private

  def bust_cache!
    self.class.bust_cache!
  end
end
