require "test_helper"

class UserTest < ActiveSupport::TestCase
  test "downcases and strips email_address" do
    user = User.new(email_address: " DOWNCASED@EXAMPLE.COM ")
    assert_equal("downcased@example.com", user.email_address)
  end

  # ─── canonical_email ─────────────────────────────────────────

  test "canonicalize_email returns nil for blank input" do
    assert_nil User.canonicalize_email(nil)
    assert_nil User.canonicalize_email("")
  end

  test "canonicalize_email is identity for plain emails" do
    assert_equal "user@example.com", User.canonicalize_email("user@example.com")
  end

  test "canonicalize_email strips plus suffix" do
    assert_equal "user@example.com", User.canonicalize_email("user+tag@example.com")
  end

  test "canonicalize_email strips dots for Gmail" do
    assert_equal "user@gmail.com", User.canonicalize_email("u.s.e.r@gmail.com")
  end

  test "canonicalize_email strips plus and dots for Gmail" do
    assert_equal "user@gmail.com", User.canonicalize_email("u.s.e.r+tag@gmail.com")
  end

  test "canonicalize_email folds googlemail.com to gmail.com" do
    assert_equal "user@gmail.com", User.canonicalize_email("u.s.e.r@googlemail.com")
  end

  test "canonicalize_email handles multiple plus signs (splits on first)" do
    assert_equal "user@gmail.com", User.canonicalize_email("user+a+b+c@gmail.com")
  end

  test "canonicalize_email preserves dots for non-Gmail providers" do
    assert_equal "u.s.e.r@yahoo.com", User.canonicalize_email("u.s.e.r@yahoo.com")
  end

  test "canonicalize_email is case insensitive" do
    assert_equal "user@gmail.com", User.canonicalize_email("USER+Tag@Gmail.COM")
  end

  test "before_validation auto-sets canonical_email on create" do
    user = User.new(email_address: "test+tag@example.com", password: "password123")
    user.valid?
    assert_equal "test@example.com", user.canonical_email
  end

  test "before_validation recomputes canonical_email on email change" do
    user = users(:regular_user)
    user.email_address = "new+tag@example.com"
    user.valid?
    assert_equal "new@example.com", user.canonical_email
  end

  test "validates canonical_email uniqueness" do
    existing = users(:regular_user)
    # Try to create a user with a plus-addressed version of the same email
    new_user = User.new(
      email_address: "#{existing.email_address.split('@').first}+dup@#{existing.email_address.split('@').last}",
      password: "password123"
    )
    assert_not new_user.valid?
    assert new_user.errors[:canonical_email].any?
  end

  test "blocked user can share canonical_email with active user" do
    existing = users(:regular_user)
    blocked = User.create!(
      email_address: "blocked-shell-#{SecureRandom.hex(4)}@example.com",
      password: "password123"
    )
    blocked.update_columns(
      canonical_email: existing.canonical_email,
      blocked_at: Time.current
    )
    assert blocked.valid?, "Blocked user with duplicate canonical_email should be valid"
  end

  test "merged user can share canonical_email with active user" do
    existing = users(:regular_user)
    merged = User.create!(
      email_address: "merged-shell-#{SecureRandom.hex(4)}@example.com",
      password: "password123"
    )
    merged.update_columns(
      canonical_email: existing.canonical_email,
      merged_at: Time.current,
      merged_into_id: existing.id
    )
    assert merged.valid?, "Merged user with duplicate canonical_email should be valid"
  end

  test "cross-table validation rejects canonical collision with linked email of another user" do
    other_user = users(:verified_user)
    LinkedEmail.create!(user: other_user, email: "crosstest@example.com", source: "manual")

    user = User.new(email_address: "crosstest+dup@example.com", password: "password123")
    assert_not user.valid?
    assert user.errors[:email_address].any?
  end

  # ─── find_by_email_or_canonical ───────────────────────────────

  test "find_by_email_or_canonical finds by exact email" do
    user = users(:regular_user)
    assert_equal user, User.find_by_email_or_canonical(user.email_address)
  end

  test "find_by_email_or_canonical finds by canonical match" do
    user = users(:regular_user)
    assert_equal user, User.find_by_email_or_canonical("#{user.email_address.split('@').first}+plus@#{user.email_address.split('@').last}")
  end

  test "find_by_email_or_canonical returns nil for no match" do
    assert_nil User.find_by_email_or_canonical("nonexistent@example.com")
  end

  test "find_by_email_or_canonical returns nil for nil input" do
    assert_nil User.find_by_email_or_canonical(nil)
  end

  # ─── first_name ─────────────────────────────────────────────

  test "first_name returns first_name_extracted when present" do
    user = users(:verified_user)
    user.update_column(:first_name_extracted, "Jane")
    assert_equal "Jane", user.first_name
  end

  test "first_name falls back to name.split.first" do
    user = users(:verified_user)
    assert_nil user.first_name_extracted
    assert_equal "Verified", user.first_name  # "Verified User" → "Verified"
  end

  test "first_name handles nil name" do
    user = users(:one)
    assert_nil user.name
    assert_nil user.first_name
  end

  test "first_name handles empty name" do
    user = users(:verified_user)
    user.name = ""
    assert_nil user.first_name
  end

  test "after_update queues ExtractFirstNameJob when name changes" do
    user = users(:verified_user)
    ExtractFirstNameJob.expects(:perform_later).with(user.id).once
    user.update!(name: "New Name")
  end

  test "after_update does not queue job when name unchanged" do
    user = users(:verified_user)
    ExtractFirstNameJob.expects(:perform_later).never
    user.update!(city: "Oakland")
  end

  # ─── discovered users ──────────────────────────────────────

  test "discovered? returns true when discovered_via is present" do
    user = ContactDiscoveryService.find_or_discover("disc-test@example.com", source: "inbox_cc")
    assert user.discovered?
  end

  test "discovered? returns false for regular users" do
    refute users(:verified_user).discovered?
  end

  test "scope real excludes discovered users" do
    ContactDiscoveryService.find_or_discover("scope-test@example.com", source: "inbox_cc")
    real_emails = User.real.pluck(:email_address)
    refute_includes real_emails, "scope-test@example.com"
    assert_includes real_emails, "verified@example.com"
  end

  test "scope discovered includes only discovered users" do
    ContactDiscoveryService.find_or_discover("disc-scope@example.com", source: "inbox_cc")
    discovered_emails = User.discovered.pluck(:email_address)
    assert_includes discovered_emails, "disc-scope@example.com"
    refute_includes discovered_emails, "verified@example.com"
  end

  # ─── registration_ip callback ──────────────────────────────

  test "before_create sets registration_ip from Current.registration_ip" do
    Current.registration_ip = "203.0.113.42"
    user = User.create!(email_address: "ip-test-#{SecureRandom.hex(4)}@example.com")
    assert_equal "203.0.113.42", user.registration_ip
  ensure
    Current.reset
  end

  test "before_create does not overwrite explicit registration_ip" do
    Current.registration_ip = "203.0.113.42"
    user = User.new(email_address: "ip-test-#{SecureRandom.hex(4)}@example.com", registration_ip: "10.0.0.1")
    user.save!
    assert_equal "10.0.0.1", user.registration_ip
  ensure
    Current.reset
  end

  test "before_create leaves registration_ip nil when Current.registration_ip is nil" do
    Current.registration_ip = nil
    user = User.create!(email_address: "ip-test-#{SecureRandom.hex(4)}@example.com")
    assert_nil user.registration_ip
  ensure
    Current.reset
  end

  # ─── sharing_ip_neighborhood scope ─────────────────────────

  test "sharing_ip_neighborhood matches exact IPv4" do
    u1 = User.create!(email_address: "ipv4-a@example.com", registration_ip: "203.0.113.10")
    u2 = User.create!(email_address: "ipv4-b@example.com", last_sign_in_ip: "203.0.113.10")
    u3 = User.create!(email_address: "ipv4-c@example.com", registration_ip: "198.51.100.5")

    results = User.sharing_ip_neighborhood("203.0.113.10")
    assert_includes results, u1
    assert_includes results, u2
    refute_includes results, u3
  end

  test "sharing_ip_neighborhood matches IPv6 /48 prefix" do
    u1 = User.create!(email_address: "ipv6-a@example.com", registration_ip: "2605:59c1:2ff2:c910:312d:2ab6:a094:c0f0")
    u2 = User.create!(email_address: "ipv6-b@example.com", registration_ip: "2605:59c1:2ff2:aaaa:bbbb:cccc:dddd:eeee")
    u3 = User.create!(email_address: "ipv6-c@example.com", registration_ip: "2605:59c1:3000::1") # different /48

    results = User.sharing_ip_neighborhood("2605:59c1:2ff2:c910:312d:2ab6:a094:c0f0")
    assert_includes results, u1
    assert_includes results, u2
    refute_includes results, u3
  end

  test "sharing_ip_neighborhood returns none for blank IP" do
    assert_empty User.sharing_ip_neighborhood(nil)
    assert_empty User.sharing_ip_neighborhood("")
  end

  # ─── avatar validation ──────────────────────────────────────

  test "accepts valid image content types for avatar" do
    user = users(:verified_user)
    %w[image/png image/jpeg image/gif image/webp].each do |content_type|
      user.avatar.attach(
        io: StringIO.new("fake image data"),
        filename: "test.#{content_type.split('/').last}",
        content_type: content_type
      )
      assert user.valid?, "Expected #{content_type} to be valid"
    end
  end

  test "rejects invalid content types for avatar" do
    user = users(:verified_user)
    user.avatar.attach(
      io: StringIO.new("not an image"),
      filename: "malicious.exe",
      content_type: "application/x-msdownload"
    )
    assert_not user.valid?
    assert user.errors[:avatar].any?
  end

  # ─── email associations ─────────────────────────────────────

  test "has_many user_emails" do
    user = users(:verified_user)
    assert_respond_to user, :user_emails
  end

  test "has_many user_replies" do
    user = users(:verified_user)
    assert_respond_to user, :user_replies
  end

  test "has scoped digest_emails association" do
    user = users(:verified_user)
    assert_respond_to user, :digest_emails
  end

  # ─── admin_rating & engagement_tier ────────────────────────

  test "admin_rating returns 3.0 default when no rated notes" do
    user = users(:regular_user)
    # regular_user has notes but none with ratings in base fixtures
    user.user_notes.update_all(rating: nil)
    assert_equal 3.0, user.admin_rating
  end

  test "admin_rating returns single rating when only one rated note" do
    user = users(:one)
    UserNote.create!(user: user, author: users(:admin_user), body: "Test", rating: 2)
    assert_equal 2.0, user.admin_rating
  end

  test "admin_rating weights Garry 3x" do
    user = User.create!(email_address: "rating-test@example.com", password: "password12345", name: "Rating Test")
    # Garry rates 1 (weight 3), admin rates 5 (weight 1)
    # Weighted avg = (1*3 + 5*1) / (3+1) = 8/4 = 2.0
    UserNote.create!(user: user, author: users(:garry_tan), body: "Bad", rating: 1)
    UserNote.create!(user: user, author: users(:admin_user), body: "Good", rating: 5)
    assert_equal 2.0, user.admin_rating
  end

  test "admin_rating Garry hold requires 3 admins to override" do
    user = User.create!(email_address: "rating-override@example.com", password: "password12345", name: "Override Test")
    # Garry rates 1 (weight 3)
    UserNote.create!(user: user, author: users(:garry_tan), body: "Bad", rating: 1)

    # Two admins rate 5 → (3 + 10) / 5 = 2.6 → still negative
    admin1 = User.create!(email_address: "admin1-rating@example.com", password: "password12345", name: "Admin 1", admin: true)
    admin2 = User.create!(email_address: "admin2-rating@example.com", password: "password12345", name: "Admin 2", admin: true)
    UserNote.create!(user: user, author: admin1, body: "Good", rating: 5)
    UserNote.create!(user: user, author: admin2, body: "Good", rating: 5)
    assert_equal 2.6, user.reload.instance_variable_set(:@admin_rating, nil) || user.admin_rating
    # Reset memoization
    user.instance_variable_set(:@admin_rating, nil)
    assert_equal 2.6, user.admin_rating

    # Three admins rate 5 → (3 + 15) / 6 = 3.0 → neutral
    admin3 = User.create!(email_address: "admin3-rating@example.com", password: "password12345", name: "Admin 3", admin: true)
    UserNote.create!(user: user, author: admin3, body: "Good", rating: 5)
    user.instance_variable_set(:@admin_rating, nil)
    assert_equal 3.0, user.admin_rating
  end

  test "admin_rating ignores unrated notes" do
    user = User.create!(email_address: "unrated-mix@example.com", password: "password12345", name: "Mix Test")
    UserNote.create!(user: user, author: users(:admin_user), body: "Just a note")
    UserNote.create!(user: user, author: users(:admin_user), body: "Rated note", rating: 4)
    assert_equal 4.0, user.admin_rating
  end

  test "admin_rating handles nil author gracefully" do
    user = User.create!(email_address: "nil-author@example.com", password: "password12345", name: "Nil Author Test")
    note = UserNote.create!(user: user, author: users(:admin_user), body: "Note", rating: 3)
    # Simulate deleted author
    note.update_column(:author_id, nil)
    user.instance_variable_set(:@admin_rating, nil)
    assert_equal 3.0, user.admin_rating
  end

  test "admin_rating is memoized" do
    user = users(:blocked_user)
    first_call = user.admin_rating
    second_call = user.admin_rating
    assert_equal first_call, second_call
  end

  test "engagement_tier returns negative when avg <= 2.0" do
    user = users(:blocked_user) # has Garry rating of 1 from fixtures
    assert_equal :negative, user.engagement_tier
  end

  test "engagement_tier returns positive when avg >= 4.0" do
    user = users(:verified_user) # has admin rating of 5 from fixtures
    assert_equal :positive, user.engagement_tier
  end

  test "engagement_tier returns neutral for default (no rated notes)" do
    user = users(:one) # no notes at all
    assert_equal :neutral, user.engagement_tier
  end

  test "engagement_tier returns neutral at boundary 2.1" do
    user = User.create!(email_address: "boundary-test@example.com", password: "password12345", name: "Boundary")
    # Create notes to get avg of ~2.5
    UserNote.create!(user: user, author: users(:admin_user), body: "Low", rating: 2)
    UserNote.create!(user: user, author: users(:admin_user), body: "Mid", rating: 3)
    assert_equal :neutral, user.engagement_tier
  end

  # ─── check_name_flag callback ──────────────────────────────

  test "check_name_flag flags single name" do
    user = users(:verified_user)
    user.update!(name: "Bob")
    assert user.name_flagged
    assert_equal "single_name", user.name_flag_reason
    assert_not_nil user.name_flagged_at
  end

  test "check_name_flag flags non-Latin name" do
    user = users(:verified_user)
    user.update!(name: "张伟")
    assert user.name_flagged
    assert_equal "non_latin_name", user.name_flag_reason
    assert_not_nil user.name_flagged_at
  end

  test "check_name_flag does not flag full Latin name" do
    user = users(:verified_user)
    user.update!(name: "Jane Smith")
    refute user.name_flagged
    assert_nil user.name_flag_reason
  end

  test "check_name_flag does not flag Latin name with diacritics" do
    user = users(:verified_user)
    user.update!(name: "José García")
    refute user.name_flagged
    assert_nil user.name_flag_reason
  end

  test "check_name_flag does not flag romanized cultural name" do
    user = users(:verified_user)
    user.update!(name: "Lakshmi Venkataraman")
    refute user.name_flagged
    assert_nil user.name_flag_reason
  end

  test "check_name_flag does not flag hyphenated name" do
    user = users(:verified_user)
    user.update!(name: "Mary-Jane Watson")
    refute user.name_flagged
    assert_nil user.name_flag_reason
  end

  test "check_name_flag skips when feature flag disabled" do
    FeatureFlag.find_by(key: "real_name_gate").update!(enabled: false)
    user = users(:verified_user)
    user.update!(name: "Bob")
    refute user.name_flagged
  end

  test "check_name_flag clears flag when name becomes valid" do
    user = users(:verified_user)
    user.update_columns(name_flagged: true, name_flag_reason: "single_name", name_flagged_at: 1.day.ago)
    user.update!(name: "Bob Smith")
    refute user.name_flagged
    assert_nil user.name_flag_reason
    assert_nil user.name_flagged_at
  end

  test "check_name_flag updates reason and timestamp on re-flag" do
    user = users(:verified_user)
    old_time = 1.day.ago
    user.update_columns(name_flagged: true, name_flag_reason: "confirmed_by_user", name_flagged_at: old_time)
    user.update!(name: "Madonna")
    assert user.name_flagged
    assert_equal "single_name", user.name_flag_reason
    assert user.name_flagged_at > old_time
  end

  test "check_name_flag flags on create via OAuth with single name" do
    user = User.create!(
      email_address: "oauth-single@example.com",
      name: "Madonna",
      provider: "google",
      uid: "12345",
      password: SecureRandom.hex(32)
    )
    assert user.name_flagged
    assert_equal "single_name", user.name_flag_reason
  end

  test "check_name_flag does not flag on create with full name" do
    user = User.create!(
      email_address: "oauth-full@example.com",
      name: "Jane Smith",
      provider: "google",
      uid: "12346",
      password: SecureRandom.hex(32)
    )
    refute user.name_flagged
  end

  test "creates UserMemory when name is flagged" do
    user = users(:verified_user)
    assert_difference "UserMemory.count", 1 do
      user.update!(name: "Bob", name_flagged: true, name_flag_reason: "single_name", name_flagged_at: Time.current)
    end
    memory = user.memories.last
    assert_equal "fact", memory.memory_type
    assert_equal "behavior", memory.category
    assert_includes memory.content, "Bob"
    assert_equal "name_gate", memory.source_context
  end

  test "does not create UserMemory when name_flagged stays false" do
    user = users(:verified_user)
    assert_no_difference "UserMemory.count" do
      user.update!(name: "Jane Smith")
    end
  end

  # ─── digest_auth token ──────────────────────────────────────

  test "generates digest_auth token" do
    user = users(:verified_user)
    token = user.generate_token_for(:digest_auth)
    assert token.present?
    assert token.is_a?(String)
  end

  test "digest_auth token resolves back to user" do
    user = users(:verified_user)
    token = user.generate_token_for(:digest_auth)
    resolved = User.find_by_token_for(:digest_auth, token)
    assert_equal user.id, resolved.id
  end

  test "digest_auth token is separate from magic_link token" do
    user = users(:verified_user)
    digest_token = user.generate_token_for(:digest_auth)
    magic_token = user.generate_token_for(:magic_link)

    # digest_auth token should NOT resolve via :magic_link
    assert_nil User.find_by_token_for(:magic_link, digest_token)
    # magic_link token should NOT resolve via :digest_auth
    assert_nil User.find_by_token_for(:digest_auth, magic_token)
  end

  # ─── agent_session token ────────────────────────────────────

  test "generates agent_session token" do
    user = users(:verified_user)
    token = user.generate_token_for(:agent_session)
    assert token.present?
    assert token.is_a?(String)
  end

  test "agent_session token resolves back to the user" do
    user = users(:verified_user)
    token = user.generate_token_for(:agent_session)
    assert_equal user.id, User.find_by_token_for(:agent_session, token).id
  end

  test "agent_session token is namespace-isolated from magic_link and digest_auth" do
    user = users(:verified_user)
    agent_token  = user.generate_token_for(:agent_session)
    magic_token  = user.generate_token_for(:magic_link)
    digest_token = user.generate_token_for(:digest_auth)

    assert_nil User.find_by_token_for(:magic_link,    agent_token)
    assert_nil User.find_by_token_for(:digest_auth,   agent_token)
    assert_nil User.find_by_token_for(:agent_session, magic_token)
    assert_nil User.find_by_token_for(:agent_session, digest_token)
  end

  # ─── eligible_for_byline scope ────────────────────────────

  test "eligible_for_byline includes admins" do
    admin = users(:admin_user)
    assert_includes User.eligible_for_byline, admin
  end

  test "eligible_for_byline includes users with active membership" do
    assert_includes User.eligible_for_byline, users(:verified_user)
  end

  test "eligible_for_byline includes users with applied membership" do
    assert_includes User.eligible_for_byline, users(:applicant_user)
  end

  test "eligible_for_byline excludes blocked users" do
    refute_includes User.eligible_for_byline, users(:blocked_user)
  end

  test "eligible_for_byline excludes users with no name" do
    # Use an existing user with a membership but blank out the name
    user = users(:applicant_user)
    user.update_columns(name: nil)
    refute_includes User.eligible_for_byline, user
  end

  test "eligible_for_byline excludes users with no membership and not admin" do
    # regular_user has no membership and is not admin
    refute_includes User.eligible_for_byline, users(:regular_user)
  end

  test "eligible_for_byline excludes users with rejected membership" do
    user = users(:applicant_user)
    user.membership.update_columns(status: "rejected")
    refute_includes User.eligible_for_byline.to_a, user
  end

  # ─── member? + blocked ─────────────────────────────────────

  test "member? returns false when user is blocked with active membership" do
    user = users(:verified_user)
    assert user.member?, "precondition: user should be a member"

    user.block!(by: users(:admin_user))
    assert_not user.member?
  end

  test "member? returns false when user is blocked with approved membership" do
    user = users(:verified_user)
    user.membership.update_columns(status: "approved", activated_at: nil)
    assert user.member?, "precondition: approved user should be a member"

    user.block!(by: users(:admin_user))
    assert_not user.member?
  end

  test "member? returns true again after unblocking" do
    user = users(:verified_user)
    user.block!(by: users(:admin_user))
    assert_not user.member?

    user.unblock!
    assert user.member?
  end

  # ─── block! / unblock! membership sync ─────────────────────

  test "block! syncs membership to blocked and stores status_before_block" do
    user = users(:verified_user)
    assert_equal "active", user.membership.status

    user.block!(by: users(:admin_user))
    user.membership.reload
    assert_equal "blocked", user.membership.status
    assert_equal "active", user.membership.status_before_block
  end

  test "unblock! restores membership to status_before_block" do
    user = users(:verified_user)
    user.block!(by: users(:admin_user))
    assert_equal "blocked", user.membership.reload.status

    user.unblock!
    user.membership.reload
    assert_equal "active", user.membership.status
    assert_nil user.membership.status_before_block
  end

  test "block! on user with no membership does not crash" do
    user = users(:one) # no membership
    assert_nil user.membership
    assert_nothing_raised { user.block!(by: users(:admin_user)) }
    assert user.blocked?
  end

  test "unblock! on user with no membership does not crash" do
    user = users(:one)
    user.update!(blocked_at: Time.current, blocked_by: users(:admin_user))
    assert_nothing_raised { user.unblock! }
    assert_not user.blocked?
  end
end
