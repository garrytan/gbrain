# Detects potential duplicate user accounts across 3 signals:
#
#   1. Shared device fingerprint (highest confidence)
#   2. Same registration IP (medium)
#   3. Same email prefix (lowest)
#
# Returns grouped results for the admin duplicates dashboard.
# All queries run live — no caching needed at current scale (~2K users).
#
# Usage:
#   groups = DuplicateUserFinderService.find_all
#   groups = DuplicateUserFinderService.find_all(signal: :device_fingerprint)
#
class DuplicateUserFinderService
  SIGNALS = %i[device_fingerprint registration_ip email_prefix].freeze

  CONFIDENCE = {
    device_fingerprint: :high,
    registration_ip: :medium,
    email_prefix: :low
  }.freeze

  # Returns array of duplicate groups, each with:
  # { signal:, confidence:, users:, detail: }
  def self.find_all(signal: nil)
    signals = signal ? [signal.to_sym] : SIGNALS
    groups = []

    signals.each do |s|
      groups.concat(send(:"find_by_#{s}"))
    end

    groups.sort_by { |g| CONFIDENCE.keys.index(g[:signal]) }
  end

  class << self
    private

    def excluded_user_ids
      User.where.not(merged_at: nil)
        .or(User.where.not(blocked_at: nil))
        .pluck(:id)
    end

    def find_by_device_fingerprint
      excluded = excluded_user_ids
      # Users sharing a device fingerprint = same browser hardware
      groups = DeviceSighting
        .joins(:user)
        .where(users: { merged_at: nil, blocked_at: nil })
        .group(:device_fingerprint_id)
        .having("COUNT(DISTINCT device_sightings.user_id) > 1")
        .pluck(:device_fingerprint_id, Arel.sql("ARRAY_AGG(DISTINCT device_sightings.user_id)"))

      fingerprints = DeviceFingerprint.where(id: groups.map(&:first)).index_by(&:id)

      groups.filter_map do |fp_id, user_ids|
        clean_ids = user_ids - excluded
        next if clean_ids.size < 2

        fp = fingerprints[fp_id]
        users = User.includes(:membership).where(id: clean_ids).order(:created_at)

        {
          signal: :device_fingerprint,
          confidence: :high,
          users: users,
          detail: "Shared device fingerprint #{fp&.device_id&.first(8) || fp_id}"
        }
      end
    end

    def find_by_registration_ip
      excluded = excluded_user_ids
      groups = User.not_blocked
        .where(merged_at: nil)
        .where.not(registration_ip: nil)
        .group(:registration_ip)
        .having("COUNT(*) > 1")
        .pluck(:registration_ip, Arel.sql("ARRAY_AGG(id)"))

      groups.filter_map do |ip, user_ids|
        clean_ids = user_ids - excluded
        next if clean_ids.size < 2

        users = User.includes(:membership).where(id: clean_ids).order(:created_at)

        {
          signal: :registration_ip,
          confidence: :medium,
          users: users,
          detail: "Same registration IP: #{ip}"
        }
      end
    end

    def find_by_email_prefix
      excluded = excluded_user_ids
      # Group by canonical_email for more accurate dedup (handles plus/dot variants)
      groups = User.not_blocked
        .where(merged_at: nil)
        .where.not(canonical_email: nil)
        .group(:canonical_email)
        .having("COUNT(*) > 1")
        .pluck(:canonical_email, Arel.sql("ARRAY_AGG(id)"))

      groups.filter_map do |canonical, user_ids|
        clean_ids = user_ids - excluded
        next if clean_ids.size < 2

        users = User.includes(:membership).where(id: clean_ids).order(:created_at)

        {
          signal: :email_prefix,
          confidence: :medium_high,
          users: users,
          detail: "Same canonical email: #{canonical}"
        }
      end
    end
  end
end
