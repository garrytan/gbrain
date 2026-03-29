# IP blocklist / allowlist — enforced at the Rack layer via Rack::Attack.
#
# ═══ Block check flow ═══
#
#   request IP
#       │
#       ▼
#   match_block(ip)
#       │
#       ├── cache hit? ──▶ parse cached { allows: [...], blocks: {...} }
#       │                       │
#       │                       ├── allowlist match? ──▶ return nil (not blocked)
#       │                       │
#       │                       └── blocklist match? ──▶ return BlockMatch
#       │
#       └── cache miss? ──▶ DB query → cache → repeat
#       │
#       └── ANY exception? ──▶ return nil (FAIL OPEN)
#
# Zero DB queries on blocked requests once cache is warm.
#
class IpBlock < ApplicationRecord
  # == Data Documentation ==
  # Blocked IP address or range. Prevents access from specific IPs.
  #
  # == Key Columns ==
  # ip_cidr: inet.
  # block_type: integer.
  # reason: text (nullable).
  # blocked_by_id: integer.
  # expires_at: datetime (nullable).
  # blocked_user_id: integer (nullable).

  # Lightweight struct returned by match_block — carries just enough
  # info for logging and hit counting without loading an AR record.
  BlockMatch = Data.define(:id, :ip_cidr)

  CACHE_KEY = "ip_blocks/active_lists".freeze
  CACHE_TTL = 1.minute

  # Private / loopback / link-local ranges that must never be blocked.
  # Blocking these would lock out admins, internal services, or Fly.io routing.
  PRIVATE_RANGES = [
    IPAddr.new("127.0.0.0/8"),      # IPv4 loopback
    IPAddr.new("10.0.0.0/8"),       # RFC 1918 private
    IPAddr.new("172.16.0.0/12"),    # RFC 1918 private
    IPAddr.new("192.168.0.0/16"),   # RFC 1918 private
    IPAddr.new("::1/128"),          # IPv6 loopback
    IPAddr.new("fdaa::/16"),        # Fly.io internal WireGuard mesh
    IPAddr.new("fe80::/10")         # IPv6 link-local
  ].freeze

  belongs_to :blocked_by, class_name: "User"
  belongs_to :blocked_user, class_name: "User", optional: true

  enum :block_type, { block: 0, allow: 1 }

  validates :ip_cidr, presence: true
  validates :ip_cidr, uniqueness: { scope: :block_type, message: "already has a %{value} entry for this block type" }
  validate :ip_cidr_is_valid
  validate :ip_cidr_not_private

  before_validation :strip_ip_cidr
  after_commit :bust_cache!

  scope :active, -> { where(expires_at: nil).or(where(expires_at: Time.current..)) }
  scope :blocks, -> { block.active }
  scope :allows, -> { allow.active }
  scope :admin_list, -> { includes(:blocked_by).order(block_type: :asc, created_at: :desc) }

  # ─── Primary API ───────────────────────────────────────────
  # Returns BlockMatch if IP is blocked, nil otherwise.
  # Fail-open: any exception → nil (site stays up).
  def self.match_block(ip)
    return nil if ip.blank?

    data = cached_lists
    parsed = IPAddr.new(ip)

    # Allowlist wins — if any allow entry covers this IP, not blocked
    return nil if data[:allows].any? { |cidr| cidr.include?(parsed) }

    # Check blocklist
    _, match = data[:blocks].find { |cidr, _| cidr.include?(parsed) }
    match
  rescue => e
    Rails.logger.error("[IpBlock] match_block failed for #{ip}: #{e.class}: #{e.message}")
    nil # FAIL OPEN
  end

  def self.blocked?(ip)
    match_block(ip).present?
  end

  # ─── Subnet helper ────────────────────────────────────────
  # Returns the natural subnet for an IP:
  #   IPv4 → /24 (e.g. "1.2.3.4" → "1.2.3.0/24")
  #   IPv6 → /48 (e.g. "2001:db8:abcd::1" → "2001:db8:abcd::/48")
  def self.subnet_for(ip)
    return nil if ip.blank?
    parsed = IPAddr.new(ip)
    if parsed.ipv4?
      parsed.mask(24).to_s + "/24"
    else
      parsed.mask(48).to_s + "/48"
    end
  rescue IPAddr::InvalidAddressError
    nil
  end

  # ─── Affected users (batch query) ─────────────────────────
  # Single SQL query to find users whose registration_ip or last_sign_in_ip
  # falls within any of the given block CIDRs. Returns { block_id => [User, ...] }.
  def self.affected_users_by_block(block_ids)
    return {} if block_ids.blank?

    sql = sanitize_sql_array([<<~SQL, block_ids])
      SELECT DISTINCT ip_blocks.id AS block_id, users.id AS user_id
      FROM ip_blocks
      INNER JOIN users ON
        (users.registration_ip IS NOT NULL AND users.registration_ip::inet <<= ip_blocks.ip_cidr)
        OR (users.last_sign_in_ip IS NOT NULL AND users.last_sign_in_ip::inet <<= ip_blocks.ip_cidr)
      WHERE ip_blocks.id IN (?)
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
      # pluck returns IPAddr objects with correct mask — use directly as hash keys
      allows_list = allow.active.pluck(:ip_cidr)
      blocks_hash = block.active.pluck(:id, :ip_cidr).each_with_object({}) do |(id, cidr), h|
        h[cidr] = BlockMatch.new(id: id, ip_cidr: ip_cidr_display(cidr))
      end
      { allows: allows_list, blocks: blocks_hash }
    end
  end
  # Format IPAddr for display — includes prefix for subnets, omits /32 and /128
  def self.ip_cidr_display(ipaddr)
    return ipaddr.to_s unless ipaddr.is_a?(IPAddr)
    single_host = (ipaddr.ipv4? && ipaddr.prefix == 32) || (ipaddr.ipv6? && ipaddr.prefix == 128)
    single_host ? ipaddr.to_s : "#{ipaddr}/#{ipaddr.prefix}"
  end
  private_class_method :cached_lists, :ip_cidr_display

  private

  def strip_ip_cidr
    # Use before_type_cast to get the raw string input before inet type casts to IPAddr
    raw = ip_cidr_before_type_cast
    self.ip_cidr = raw.to_s.strip if raw.present?
  end

  def ip_cidr_is_valid
    return if ip_cidr.blank?
    # inet column returns IPAddr objects — use .to_s for IPAddr.new
    IPAddr.new(ip_cidr.to_s)
  rescue IPAddr::InvalidAddressError => e
    errors.add(:ip_cidr, "is not a valid IP address or CIDR range: #{e.message}")
  end

  def ip_cidr_not_private
    return if ip_cidr.blank?
    parsed = IPAddr.new(ip_cidr.to_s)
    if PRIVATE_RANGES.any? { |range| range.include?(parsed) || parsed.include?(range) }
      errors.add(:ip_cidr, "cannot block private, loopback, or internal IP ranges")
    end
  rescue IPAddr::InvalidAddressError
    # ip_cidr_is_valid will catch this
  end

  def bust_cache!
    self.class.bust_cache!
  end
end
