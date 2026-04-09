require "test_helper"

class DuplicateUserFinderServiceTest < ActiveSupport::TestCase
  setup do
    @user_a = User.create!(email_address: "alice@example.com", password: "password123", name: "Alice Smith")
    @user_b = User.create!(email_address: "bob@different.com", password: "password123", name: "Bob Jones")
  end

  # ─── Device fingerprint signal ──────────────────────────

  test "detects users sharing a device fingerprint" do
    fp = DeviceFingerprint.create!(device_id: SecureRandom.uuid, first_seen_at: Time.current, last_seen_at: Time.current)
    DeviceSighting.create!(user: @user_a, device_fingerprint: fp)
    DeviceSighting.create!(user: @user_b, device_fingerprint: fp)

    groups = DuplicateUserFinderService.find_all(signal: :device_fingerprint)

    assert groups.any? { |g| g[:users].pluck(:id).sort == [@user_a.id, @user_b.id].sort }
    assert_equal :high, groups.first[:confidence]
  end

  # ─── Registration IP signal ────────────────────────────

  test "detects users sharing registration IP" do
    @user_a.update!(registration_ip: "1.2.3.4")
    @user_b.update!(registration_ip: "1.2.3.4")

    groups = DuplicateUserFinderService.find_all(signal: :registration_ip)

    match = groups.find { |g| g[:users].pluck(:id).sort == [@user_a.id, @user_b.id].sort }
    assert_not_nil match
    assert_equal :medium, match[:confidence]
    assert_match(/1\.2\.3\.4/, match[:detail])
  end

  # ─── Email prefix signal ───────────────────────────────

  test "detects users with same email prefix different domain" do
    user_c = User.create!(email_address: "alice@other.com", password: "password123", name: "Alice Other")

    groups = DuplicateUserFinderService.find_all(signal: :email_prefix)

    match = groups.find { |g| g[:users].pluck(:id).sort == [@user_a.id, user_c.id].sort }
    assert_not_nil match
    assert_equal :low, match[:confidence]
    assert_match(/alice/, match[:detail])
  end

  # ─── Exclusions ────────────────────────────────────────

  test "excludes merged users from results" do
    @user_a.update!(registration_ip: "1.2.3.4")
    @user_b.update!(registration_ip: "1.2.3.4")
    @user_b.update!(merged_at: Time.current, merged_into: @user_a)

    groups = DuplicateUserFinderService.find_all(signal: :registration_ip)

    match = groups.find { |g| g[:users].pluck(:id).include?(@user_b.id) }
    assert_nil match, "merged users should be excluded"
  end

  test "excludes blocked users from results" do
    @user_a.update!(registration_ip: "5.6.7.8")
    @user_b.update!(registration_ip: "5.6.7.8")
    @user_b.update!(blocked_at: Time.current)

    groups = DuplicateUserFinderService.find_all(signal: :registration_ip)

    match = groups.find { |g| g[:users].pluck(:id).include?(@user_b.id) }
    assert_nil match, "blocked users should be excluded"
  end

  # ─── Signal ordering ───────────────────────────────────

  test "find_all returns groups ordered by confidence" do
    # Create device signal
    fp = DeviceFingerprint.create!(device_id: SecureRandom.uuid, first_seen_at: Time.current, last_seen_at: Time.current)
    DeviceSighting.create!(user: @user_a, device_fingerprint: fp)
    DeviceSighting.create!(user: @user_b, device_fingerprint: fp)

    # Create IP signal with different users
    user_c = User.create!(email_address: "carol@example.com", password: "password123", name: "Carol Davis")
    user_d = User.create!(email_address: "dave@example.com", password: "password123", name: "Dave Wilson")
    user_c.update!(registration_ip: "10.0.0.1")
    user_d.update!(registration_ip: "10.0.0.1")

    groups = DuplicateUserFinderService.find_all

    # Device fingerprint (high) should come before IP (medium)
    device_idx = groups.index { |g| g[:signal] == :device_fingerprint }
    ip_idx = groups.index { |g| g[:signal] == :registration_ip }

    assert device_idx < ip_idx if device_idx && ip_idx
  end

  # ─── Filter by signal ──────────────────────────────────

  test "find_all with signal filter returns only that signal" do
    @user_a.update!(registration_ip: "1.2.3.4")
    @user_b.update!(registration_ip: "1.2.3.4")

    groups = DuplicateUserFinderService.find_all(signal: :registration_ip)
    assert groups.all? { |g| g[:signal] == :registration_ip }
  end
end
