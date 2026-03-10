require "test_helper"

class DeviceFingerprintTest < ActiveSupport::TestCase
  # ─── Validations ───────────────────────────────────────────

  test "valid device fingerprint saves" do
    fp = DeviceFingerprint.new(
      device_id: SecureRandom.uuid,
      first_seen_at: Time.current,
      last_seen_at: Time.current
    )
    assert fp.valid?
  end

  test "rejects invalid UUID format" do
    fp = DeviceFingerprint.new(
      device_id: "not-a-uuid",
      first_seen_at: Time.current,
      last_seen_at: Time.current
    )
    assert_not fp.valid?
    assert fp.errors[:device_id].any?
  end

  test "rejects blank device_id" do
    fp = DeviceFingerprint.new(
      device_id: "",
      first_seen_at: Time.current,
      last_seen_at: Time.current
    )
    assert_not fp.valid?
  end

  test "rejects duplicate device_id" do
    fp = DeviceFingerprint.new(
      device_id: device_fingerprints(:device_one).device_id,
      first_seen_at: Time.current,
      last_seen_at: Time.current
    )
    assert_not fp.valid?
  end

  # ─── record! ───────────────────────────────────────────────

  test "record! creates new fingerprint" do
    uuid = SecureRandom.uuid
    components = { screen: "1920x1080", platform: "MacIntel" }

    fp = DeviceFingerprint.record!(device_id: uuid, components: components)

    assert_equal uuid, fp.device_id
    assert_equal "1920x1080", fp.components["screen"]
    assert fp.fingerprint_hash.present?
    assert fp.first_seen_at.present?
    assert fp.last_seen_at.present?
  end

  test "record! updates existing fingerprint" do
    existing = device_fingerprints(:device_one)
    old_first_seen = existing.first_seen_at

    fp = DeviceFingerprint.record!(
      device_id: existing.device_id,
      components: { screen: "2560x1440", platform: "MacIntel" }
    )

    assert_equal existing.id, fp.id
    assert_equal "2560x1440", fp.components["screen"]
    assert_equal old_first_seen.to_i, fp.first_seen_at.to_i # unchanged
    assert fp.last_seen_at > existing.last_seen_at # updated
  end

  test "record! generates consistent fingerprint_hash for same components" do
    uuid1 = SecureRandom.uuid
    components = { screen: "1920x1080", platform: "MacIntel", language: "en-US" }

    fp1 = DeviceFingerprint.record!(device_id: uuid1, components: components)
    expected_hash = DeviceFingerprint.compute_hash(components)

    assert_equal expected_hash, fp1.fingerprint_hash
  end

  test "record! merges devices that differ only in language" do
    uuid1 = SecureRandom.uuid
    uuid2 = SecureRandom.uuid
    base = { screen: "1728x1117", platform: "MacIntel", canvas: "abc123" }

    fp1 = DeviceFingerprint.record!(device_id: uuid1, components: base.merge(language: "en-US"))
    fp2 = DeviceFingerprint.record!(device_id: uuid2, components: base.merge(language: "en"))

    assert_equal fp1.id, fp2.id, "Same hardware with different language should merge"
  end

  # ─── Fingerprint hash dedup ──────────────────────────────

  test "record! merges into existing when fingerprint_hash matches" do
    components = { screen: "1920x1080", platform: "MacIntel", language: "en-US" }
    uuid1 = SecureRandom.uuid
    uuid2 = SecureRandom.uuid

    fp1 = DeviceFingerprint.record!(device_id: uuid1, components: components)
    fp2 = DeviceFingerprint.record!(device_id: uuid2, components: components)

    # Should return the same record — merged into fp1
    assert_equal fp1.id, fp2.id
    assert_equal uuid1, fp2.device_id
    # Orphan device_id record should be gone
    assert_nil DeviceFingerprint.find_by(device_id: uuid2)
  end

  test "record! merges sightings from orphan device into existing" do
    components = { screen: "1920x1080", platform: "MacIntel" }
    uuid1 = SecureRandom.uuid
    uuid2 = SecureRandom.uuid
    user = users(:verified_user)

    # Create first device with a sighting
    fp1 = DeviceFingerprint.record!(device_id: uuid1, components: components)
    DeviceSighting.create!(device_fingerprint: fp1, user: users(:admin_user), ip_address: "1.1.1.1")

    # Create second device (different cookie) with a sighting
    fp_orphan = DeviceFingerprint.create!(device_id: uuid2, first_seen_at: Time.current, last_seen_at: Time.current)
    DeviceSighting.create!(device_fingerprint: fp_orphan, user: user, ip_address: "2.2.2.2")

    # Now record! with uuid2 and same components — should merge into fp1
    result = DeviceFingerprint.record!(device_id: uuid2, components: components)

    assert_equal fp1.id, result.id
    assert_nil DeviceFingerprint.find_by(device_id: uuid2)

    # Both users should now be linked to fp1
    fp1.reload
    assert_includes fp1.users, users(:admin_user)
    assert_includes fp1.users, user
  end

  test "record! does not merge when fingerprint_hash differs" do
    uuid1 = SecureRandom.uuid
    uuid2 = SecureRandom.uuid

    fp1 = DeviceFingerprint.record!(device_id: uuid1, components: { screen: "1920x1080" })
    fp2 = DeviceFingerprint.record!(device_id: uuid2, components: { screen: "2560x1440" })

    assert_not_equal fp1.id, fp2.id
    assert_not_equal fp1.fingerprint_hash, fp2.fingerprint_hash
  end

  test "record! cookie re-sync: returns existing device so caller can update cookie" do
    components = { screen: "1920x1080", platform: "MacIntel" }
    uuid_original = SecureRandom.uuid
    uuid_new_cookie = SecureRandom.uuid

    fp_original = DeviceFingerprint.record!(device_id: uuid_original, components: components)
    fp_returned = DeviceFingerprint.record!(device_id: uuid_new_cookie, components: components)

    # Caller should detect mismatch and update cookie
    assert_equal uuid_original, fp_returned.device_id
    assert_not_equal uuid_new_cookie, fp_returned.device_id
  end

  # ─── record_sighting! ─────────────────────────────────────

  test "record_sighting! creates sighting for existing device" do
    user = users(:verified_user)
    device = device_fingerprints(:device_two)

    assert_difference "DeviceSighting.count", 1 do
      DeviceFingerprint.record_sighting!(
        device_id: device.device_id,
        user: user,
        ip: "1.2.3.4"
      )
    end

    sighting = DeviceSighting.last
    assert_equal device, sighting.device_fingerprint
    assert_equal user, sighting.user
    assert_equal "1.2.3.4", sighting.ip_address
  end

  test "record_sighting! is idempotent (no duplicate)" do
    user = users(:admin_user)
    device = device_fingerprints(:device_one)

    # Sighting already exists in fixtures
    assert_no_difference "DeviceSighting.count" do
      DeviceFingerprint.record_sighting!(
        device_id: device.device_id,
        user: user,
        ip: "5.6.7.8"
      )
    end
  end

  test "record_sighting! creates device if it doesn't exist" do
    user = users(:verified_user)
    new_uuid = SecureRandom.uuid

    assert_difference ["DeviceFingerprint.count", "DeviceSighting.count"], 1 do
      DeviceFingerprint.record_sighting!(
        device_id: new_uuid,
        user: user,
        ip: "9.8.7.6"
      )
    end
  end

  test "record_sighting! fails silently on error" do
    # nil user should not raise
    result = DeviceFingerprint.record_sighting!(
      device_id: SecureRandom.uuid,
      user: nil,
      ip: "1.2.3.4"
    )
    assert_nil result
  end

  # ─── Race condition retry ──────────────────────────────────

  test "record! retries on RecordNotUnique and succeeds" do
    uuid = SecureRandom.uuid
    components = { screen: "1920x1080", platform: "MacIntel" }

    call_count = 0
    original_save = DeviceFingerprint.instance_method(:save!)

    DeviceFingerprint.define_method(:save!) do |**args|
      call_count += 1
      if call_count == 1
        raise ActiveRecord::RecordNotUnique.new("duplicate key")
      end
      original_save.bind(self).call(**args)
    end

    fp = DeviceFingerprint.record!(device_id: uuid, components: components)
    assert fp.persisted?
    assert_equal 2, call_count
  ensure
    # Restore original save! method
    DeviceFingerprint.define_method(:save!) { |**args| super(**args) }
  end

  test "record! raises after retries exhausted" do
    uuid = SecureRandom.uuid
    components = { screen: "1920x1080", platform: "MacIntel" }

    DeviceFingerprint.define_method(:save!) do |**args|
      raise ActiveRecord::RecordNotUnique.new("duplicate key")
    end

    assert_raises(ActiveRecord::RecordNotUnique) do
      DeviceFingerprint.record!(device_id: uuid, components: components)
    end
  ensure
    DeviceFingerprint.define_method(:save!) { |**args| super(**args) }
  end

  # ─── Hash stability ──────────────────────────────────────

  test "compute_hash produces same result for numeric vs string values" do
    hash_numeric = DeviceFingerprint.compute_hash({ cores: 8, screen: "1920x1080" })
    hash_string = DeviceFingerprint.compute_hash({ cores: "8", screen: "1920x1080" })

    assert_equal hash_numeric, hash_string, "Numeric and string component values should produce the same hash"
  end

  test "compute_hash excludes language from hash" do
    hash_with = DeviceFingerprint.compute_hash({ screen: "1920x1080", language: "en-US" })
    hash_without = DeviceFingerprint.compute_hash({ screen: "1920x1080", language: "fr" })

    assert_equal hash_with, hash_without, "Language should be excluded from fingerprint hash"
  end

  # ─── Associations ──────────────────────────────────────────

  test "users through device_sightings" do
    device = device_fingerprints(:device_one)
    assert_includes device.users, users(:admin_user)
    assert_includes device.users, users(:regular_user)
  end

  test "destroying fingerprint destroys sightings" do
    device = device_fingerprints(:device_one)
    sighting_count = device.device_sightings.count
    assert sighting_count > 0

    assert_difference "DeviceSighting.count", -sighting_count do
      device.destroy!
    end
  end
end
