# Persistent device identification — links users across accounts by device.
#
# ═══ Two-identifier strategy ═══
#
#   Server (authoritative):  httponly signed cookie "_gl_did" (10-year, UUID v4)
#   Client (resilience):     localStorage "gl_device_id" (backup for cookie clears)
#
# ═══ Sighting flow ═══
#
#   User visits ──▶ ensure_device_id (cookie set)
#       │
#       ▼
#   JS fingerprint controller ──▶ POST /device_fingerprints
#       │                             │
#       ▼                             ▼
#   On login ──▶ record_sighting!     record! (upsert fingerprint)
#       │
#       ▼
#   DeviceSighting links device ↔ user
#
class DeviceFingerprint < ApplicationRecord
  # == Data Documentation ==
  # Browser fingerprint computed from user agent, screen, fonts, etc.
  #
  # == Key Columns ==
  # device_id: uuid.
  # fingerprint_hash: string (nullable).
  # components: jsonb (nullable).
  # first_seen_at: datetime.
  # last_seen_at: datetime.

  has_many :device_sightings, dependent: :destroy
  has_many :users, through: :device_sightings

  validates :device_id, presence: true, uniqueness: true,
    format: { with: /\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/i, message: "must be a valid UUID" }

  # Upsert a fingerprint — deduplicates by fingerprint_hash.
  # If the same browser fingerprint exists under a different device_id (e.g. cookie was cleared),
  # merges into the existing record and returns it so the caller can update the cookie.
  # Concurrent requests with the same fingerprint_hash but different device_id
  # can race past the where.not check. rescue/retry handles RecordNotUnique
  # from the unique index on device_id — on retry, the committed record is
  # visible and the merge or find_or_initialize_by path succeeds.
  def self.record!(device_id:, components: {})
    retries = 0
    begin
      now = Time.current
      hash = components.present? ? compute_hash(components) : nil

      # If fingerprint hash matches an existing record (from a previous cookie), use that one
      if hash.present?
        existing = where(fingerprint_hash: hash).where.not(device_id: device_id).first
        if existing
          # Merge: absorb sightings from the new device_id record if it exists
          orphan = find_by(device_id: device_id)
          if orphan && orphan.id != existing.id
            orphan.device_sightings.each do |s|
              DeviceSighting.find_or_create_by!(device_fingerprint: existing, user_id: s.user_id) do |ns|
                ns.ip_address = s.ip_address
              end
            end
            orphan.destroy!
          end
          existing.update!(components: components, last_seen_at: now)
          return existing
        end
      end

      fp = find_or_initialize_by(device_id: device_id)
      fp.components = components if components.present?
      fp.fingerprint_hash = hash if hash
      fp.first_seen_at ||= now
      fp.last_seen_at = now
      fp.save!
      fp
    rescue ActiveRecord::RecordNotUnique
      retries += 1
      retry if retries < 2
      raise
    end
  end

  # Record that a device was seen with a specific user.
  # Must not break login — all errors rescued.
  def self.record_sighting!(device_id:, user:, ip: nil)
    return if device_id.blank? || user.blank?

    fp = find_by(device_id: device_id)
    fp ||= create!(device_id: device_id, first_seen_at: Time.current, last_seen_at: Time.current)

    sighting = DeviceSighting.find_or_create_by!(device_fingerprint: fp, user: user) do |s|
      s.ip_address = ip
    end
    # Update IP if it changed (find_or_create_by doesn't update existing records)
    sighting.update!(ip_address: ip) if ip.present? && sighting.ip_address != ip
    sighting
  rescue => e
    Rails.logger.error("[DeviceFingerprint] record_sighting! failed: #{e.class}: #{e.message}")
    nil
  end

  # Hash only hardware-stable components for dedup. Volatile settings like
  # language are stored in components but excluded from the identity hash.
  HASH_EXCLUDE_KEYS = %w[language user_agent].to_set

  def self.compute_hash(components)
    stable = components.reject { |k, _| HASH_EXCLUDE_KEYS.include?(k.to_s) }
    Digest::SHA256.hexdigest(stable.transform_values(&:to_s).sort.to_json)
  end
end
