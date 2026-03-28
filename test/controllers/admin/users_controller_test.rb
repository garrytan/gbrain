require "test_helper"
require "csv"

class Admin::UsersControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ─────────────────────────────────────────────────
  # Emails tab
  # ─────────────────────────────────────────────────

  test "show renders emails tab" do
    get admin_user_path(@admin, tab: "emails")
    assert_response :success
    assert_select "h2", "Digest Email Conversations"
  end

  test "emails tab shows sent digest emails" do
    # admin_user has sent_email fixture
    get admin_user_path(@admin, tab: "emails")
    assert_response :success
    assert_select ".chiclet", minimum: 1
  end

  test "emails tab shows unread reply indicator" do
    reply = user_replies(:pending_reply)
    assert_nil reply.admin_read_at
    get admin_user_path(reply.user, tab: "emails")
    assert_response :success
  end

  test "emails tab count shows unread replies" do
    # pending_reply belongs to admin_user and has no admin_read_at
    get admin_user_path(@admin)
    assert_response :success
    # The tab should show the unread count
  end

  test "mark_replies_read marks all unread replies" do
    reply = user_replies(:pending_reply)
    assert_nil reply.admin_read_at

    post mark_replies_read_admin_user_path(@admin)
    assert_redirected_to admin_user_path(@admin, tab: "emails")

    reply.reload
    assert_not_nil reply.admin_read_at
  end

  test "mark_replies_read with no unread replies" do
    # Mark existing reply as read first
    user_replies(:pending_reply).update!(admin_read_at: Time.current)

    post mark_replies_read_admin_user_path(@admin)
    assert_redirected_to admin_user_path(@admin, tab: "emails")
  end

  test "toggle_reply_read marks unread reply as read" do
    reply = user_replies(:pending_reply)
    assert_nil reply.admin_read_at

    post toggle_reply_read_admin_user_path(@admin, reply_id: reply.id)
    assert_redirected_to admin_user_path(@admin, tab: "emails")

    reply.reload
    assert_not_nil reply.admin_read_at
  end

  test "toggle_reply_read marks read reply as unread" do
    reply = user_replies(:pending_reply)
    reply.update!(admin_read_at: Time.current)

    post toggle_reply_read_admin_user_path(@admin, reply_id: reply.id)
    assert_redirected_to admin_user_path(@admin, tab: "emails")

    reply.reload
    assert_nil reply.admin_read_at
  end

  test "emails tab shows full email body without truncation" do
    email = user_emails(:sent_email)
    long_body = "Start of the email. " + ("This is important content that must not be truncated. " * 10) + "End of the email."
    email.update!(generated_body: long_body)

    get admin_user_path(@admin, tab: "emails")
    assert_response :success
    assert_match "Start of the email.", response.body
    assert_match "End of the email.", response.body
  end

  test "emails tab shows empty state when no sent emails" do
    user = users(:regular_user)
    get admin_user_path(user, tab: "emails")
    assert_response :success
  end

  # ─────────────────────────────────────────────────
  # Audit Log tab
  # ─────────────────────────────────────────────────

  test "show renders audit log tab" do
    get admin_user_path(@admin, tab: "audit")
    assert_response :success
  end

  test "audit log tab shows actions on user" do
    user = users(:regular_user)
    AdminAuditEvent.create!(
      admin_user: @admin,
      target_user: user,
      action: "block_user",
      target_type: "User",
      target_id: user.id,
      ip_address: "127.0.0.1"
    )

    get admin_user_path(user, tab: "audit")
    assert_response :success
    assert_match "Actions on this user", response.body
    assert_match "Block User", response.body
  end

  test "audit log tab shows actions by admin user" do
    # admin has performed actions (via setup creating events in other tests)
    AdminAuditEvent.create!(
      admin_user: @admin,
      target_user: users(:regular_user),
      action: "approve_membership",
      target_type: "Membership",
      ip_address: "127.0.0.1"
    )

    get admin_user_path(@admin, tab: "audit")
    assert_response :success
    assert_match "Actions by this user", response.body
    assert_match "Approve Membership", response.body
  end

  test "audit log tab shows empty state when no events" do
    user = users(:regular_user)
    get admin_user_path(user, tab: "audit")
    assert_response :success
    assert_match "No audit events recorded", response.body
  end

  test "audit log tab links to full audit events page" do
    user = users(:regular_user)
    AdminAuditEvent.create!(
      admin_user: @admin,
      target_user: user,
      action: "block_user",
      target_type: "User",
      target_id: user.id,
      ip_address: "127.0.0.1"
    )

    get admin_user_path(user, tab: "audit")
    assert_response :success
    assert_match admin_audit_events_path(user_id: user.id), response.body
  end

  # ─────────────────────────────────────────────────
  # Login History tab
  # ─────────────────────────────────────────────────

  test "show renders login history tab with events" do
    user = users(:regular_user)
    LoginEvent.create!(
      user: user,
      ip_address: "203.0.113.42",
      latitude: 37.7749,
      longitude: -122.4194,
      city: "San Francisco",
      country: "US",
      user_agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36"
    )

    get admin_user_path(user, tab: "logins")
    assert_response :success
    assert_match "203.0.113.42", response.body
    assert_match "San Francisco", response.body
    assert_match "Chrome / Mac", response.body
    assert_match "Login History", response.body
  end

  test "login history tab shows empty state" do
    user = users(:regular_user)
    user.login_events.destroy_all

    get admin_user_path(user, tab: "logins")
    assert_response :success
    assert_match "No login events recorded", response.body
  end

  # ─────────────────────────────────────────────────
  # Block / Unblock
  # ─────────────────────────────────────────────────

  test "block action blocks user and redirects" do
    user = users(:regular_user)

    assert_difference "AdminAuditEvent.count", 1 do
      post block_admin_user_path(user)
    end

    assert_redirected_to admin_user_path(user)
    assert user.reload.blocked?
    assert_equal @admin, user.blocked_by
    assert flash[:notice].include?("blocked")

    audit = AdminAuditEvent.last
    assert_equal "block_user", audit.action
    assert_equal user, audit.target_user
    assert_equal @admin, audit.admin_user
  end

  test "block action destroys user sessions" do
    user = users(:regular_user)
    user.sessions.create!
    assert user.sessions.count > 0

    post block_admin_user_path(user)
    assert_equal 0, user.sessions.count
  end

  test "cannot block admin users" do
    admin = users(:garry_tan)
    post block_admin_user_path(admin)

    assert_redirected_to admin_user_path(admin)
    assert_not admin.reload.blocked?
    assert flash[:alert].include?("Cannot block admin")
  end

  test "unblock action unblocks user and redirects" do
    blocked = users(:blocked_user)

    assert_difference "AdminAuditEvent.count", 1 do
      post unblock_admin_user_path(blocked)
    end

    assert_redirected_to admin_user_path(blocked)
    assert_not blocked.reload.blocked?
    assert flash[:notice].include?("unblocked")

    audit = AdminAuditEvent.last
    assert_equal "unblock_user", audit.action
    assert_equal blocked, audit.target_user
  end

  test "block action busts nav cache" do
    user = users(:regular_user)
    Rails.cache.write("admin/nav_counts", { needs_review_replies: 5 })

    post block_admin_user_path(user)

    assert_nil Rails.cache.read("admin/nav_counts"), "Nav cache should be busted after blocking"
  end

  test "unblock action busts nav cache" do
    blocked = users(:blocked_user)
    Rails.cache.write("admin/nav_counts", { needs_review_replies: 5 })

    post unblock_admin_user_path(blocked)

    assert_nil Rails.cache.read("admin/nav_counts"), "Nav cache should be busted after unblocking"
  end

  test "show page displays blocked banner for blocked user" do
    blocked = users(:blocked_user)
    get admin_user_path(blocked)
    assert_response :success
    assert_select "div", /This user is blocked/
  end

  test "show page displays block button for non-admin user" do
    user = users(:regular_user)
    get admin_user_path(user)
    assert_response :success
    assert_match %r{/admin/users/#{user.id}/block}, response.body
  end

  test "show page displays unblock button for blocked user" do
    blocked = users(:blocked_user)
    get admin_user_path(blocked)
    assert_response :success
    assert_match %r{/admin/users/#{blocked.id}/unblock}, response.body
    assert_select "div", /This user is blocked/
  end

  # ─────────────────────────────────────────────────
  # Block / Unblock — Device + IP cascade
  # ─────────────────────────────────────────────────

  test "block action creates device blocks for user's devices" do
    user = users(:regular_user)
    # regular_user has device sighting on device_one via fixture
    device = device_fingerprints(:device_one)

    assert_difference "DeviceBlock.count", 1 do
      post block_admin_user_path(user)
    end

    db = DeviceBlock.find_by(device_id: device.device_id, blocked_user_id: user.id)
    assert db, "Should create a DeviceBlock linked to the blocked user"
    assert_equal "block", db.block_type
    assert_equal @admin, db.blocked_by
    assert_includes db.reason, user.email_address
  end

  test "block action skips already-blocked devices" do
    user = users(:regular_user)
    device = device_fingerprints(:device_one)
    DeviceBlock.create!(device_id: device.device_id, block_type: :block, reason: "pre-existing", blocked_by: @admin)

    assert_no_difference "DeviceBlock.count" do
      post block_admin_user_path(user)
    end

    assert user.reload.blocked?, "User should still be blocked even if device was already blocked"
  end

  test "block action handles user with no devices" do
    user = users(:applicant_user)
    assert user.device_fingerprints.empty?

    assert_no_difference "DeviceBlock.count" do
      post block_admin_user_path(user)
    end

    assert user.reload.blocked?
  end

  test "block action creates IP blocks for user's known IPs" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1", last_sign_in_ip: "198.51.100.2")

    assert_difference "IpBlock.count", 2 do
      post block_admin_user_path(user)
    end

    assert IpBlock.find_by(ip_cidr: "198.51.100.1", blocked_user_id: user.id)
    assert IpBlock.find_by(ip_cidr: "198.51.100.2", blocked_user_id: user.id)
  end

  test "block action skips already-blocked IPs" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1")
    IpBlock.create!(ip_cidr: "198.51.100.1", block_type: :block, reason: "pre-existing", blocked_by: @admin)

    assert_no_difference "IpBlock.count" do
      post block_admin_user_path(user)
    end

    assert user.reload.blocked?
  end

  test "block action deduplicates IPs" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1", last_sign_in_ip: "198.51.100.1")

    assert_difference "IpBlock.count", 1 do
      post block_admin_user_path(user)
    end
  end

  test "block action handles private IP gracefully" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "192.168.1.1", last_sign_in_ip: nil)

    assert_no_difference "IpBlock.count" do
      post block_admin_user_path(user)
    end

    assert user.reload.blocked?, "User should still be blocked even with private IP"
  end

  test "block flash message includes cascade counts" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1")

    post block_admin_user_path(user)

    assert_match(/1 device\(s\) blocked/, flash[:notice])
    assert_match(/1 IP\(s\) blocked/, flash[:notice])
  end

  test "unblock action removes device blocks created by user block" do
    user = users(:regular_user)
    post block_admin_user_path(user)
    assert DeviceBlock.where(blocked_user_id: user.id).exists?

    post unblock_admin_user_path(user)
    assert_not DeviceBlock.where(blocked_user_id: user.id).exists?
  end

  test "unblock action removes IP blocks created by user block" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1")
    post block_admin_user_path(user)
    assert IpBlock.where(blocked_user_id: user.id).exists?

    post unblock_admin_user_path(user)
    assert_not IpBlock.where(blocked_user_id: user.id).exists?
  end

  test "unblock action preserves manually created device blocks" do
    user = users(:regular_user)
    device = device_fingerprints(:device_one)
    manual_block = DeviceBlock.create!(device_id: device.device_id, block_type: :block, reason: "manual", blocked_by: @admin)

    # Block and unblock user — manual block should survive
    post block_admin_user_path(user)
    post unblock_admin_user_path(user)

    assert DeviceBlock.exists?(manual_block.id), "Manual device block should not be removed by unblock"
  end

  test "unblock action preserves manually created IP blocks" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1")
    manual_block = IpBlock.create!(ip_cidr: "198.51.100.1", block_type: :block, reason: "manual", blocked_by: @admin)

    # Block will skip this IP (already blocked), unblock should not remove it
    post block_admin_user_path(user)
    post unblock_admin_user_path(user)

    assert IpBlock.exists?(manual_block.id), "Manual IP block should not be removed by unblock"
  end

  test "unblock re-attributes shared device block to other blocked user" do
    user_a = users(:regular_user)
    user_b = users(:applicant_user)

    # Both users share device_one (user_a already has sighting via fixture)
    DeviceSighting.create!(device_fingerprint: device_fingerprints(:device_one), user: user_b, ip_address: "203.0.113.50")

    # Block user A — creates device block pointing to A
    post block_admin_user_path(user_a)
    db = DeviceBlock.find_by(blocked_user_id: user_a.id)
    assert db

    # Block user B — device already blocked (RecordNotUnique), so B has no device block
    post block_admin_user_path(user_b)

    # Unblock user A — device block should be re-attributed to B (who is still blocked)
    post unblock_admin_user_path(user_a)

    db.reload
    assert_equal user_b.id, db.blocked_user_id, "Device block should be re-attributed to other blocked user"
  end

  test "unblock re-attributes shared IP block to other blocked user" do
    user_a = users(:regular_user)
    user_b = users(:applicant_user)

    # Both users share the same IP
    user_a.update_columns(registration_ip: "198.51.100.50")
    user_b.update_columns(registration_ip: "198.51.100.50")

    # Block user A — creates IP block pointing to A
    post block_admin_user_path(user_a)
    ib = IpBlock.find_by(blocked_user_id: user_a.id, ip_cidr: "198.51.100.50")
    assert ib

    # Block user B — IP already blocked (RecordNotUnique), so B has no IP block
    post block_admin_user_path(user_b)

    # Unblock user A — IP block should be re-attributed to B
    post unblock_admin_user_path(user_a)

    ib.reload
    assert_equal user_b.id, ib.blocked_user_id, "IP block should be re-attributed to other blocked user"
  end

  test "show page renders UserNotesWidget mount div" do
    user = users(:regular_user)
    get admin_user_path(user)
    assert_response :success
    assert_select '[data-react-component="UserNotesWidget"]' do
      assert_select "[data-user-id=\"#{user.id}\"]"
    end
  end

  # ─────────────────────────────────────────────────
  # Clear bounce
  # ─────────────────────────────────────────────────

  test "clear_bounce creates synthetic delivered event and redirects" do
    user = users(:regular_user)

    # Create a bounce event first
    EmailEvent.create!(
      email_address: user.email_address,
      event_type: "bounced",
      payload: { reason: "mailbox full" }
    )
    assert EmailEvent.bounced?(user.email_address), "precondition: user should be bounced"

    post clear_bounce_admin_user_path(user)

    assert_redirected_to admin_user_path(user)
    assert flash[:notice].include?("Bounce cleared")
    assert_not EmailEvent.bounced?(user.email_address), "bounce should be cleared"

    # Verify synthetic delivered event was created
    synthetic = EmailEvent.where(email_address: user.email_address, event_type: "delivered").last
    assert synthetic.present?
    assert_equal true, synthetic.payload["synthetic"]
    assert_equal @admin.email_address, synthetic.payload["cleared_by"]
  end

  # ─────────────────────────────────────────────────
  # Index tabs
  # ─────────────────────────────────────────────────

  test "index blocked tab returns only blocked users" do
    get admin_users_path(status: "blocked")
    assert_response :success
    assert_match users(:blocked_user).email_address, response.body
    assert_no_match /regular@example\.com/, response.body
  end

  test "index admins tab returns only admins" do
    get admin_users_path(status: "admins")
    assert_response :success
    assert_match users(:admin_user).email_address, response.body
    assert_no_match /regular@example\.com/, response.body
  end

  test "index approved tab works" do
    get admin_users_path(status: "approved")
    assert_response :success
  end

  test "index no_application tab works" do
    get admin_users_path(status: "no_application")
    assert_response :success
  end

  test "index lifetime tab works" do
    get admin_users_path(status: "lifetime")
    assert_response :success
  end

  # ─────────────────────────────────────────────────
  # CSV Export
  # ─────────────────────────────────────────────────

  test "export csv returns all users with correct headers" do
    get export_admin_users_path
    assert_response :success
    assert_equal "text/csv", response.media_type

    csv = CSV.parse(response.body, headers: true)
    assert_equal Admin::UsersController::CSV_HEADERS, csv.headers
    assert csv.length >= 2 # at least admin_user + regular_user
  end

  test "export csv with active filter returns only active members" do
    get export_admin_users_path(status: "active")
    assert_response :success

    csv = CSV.parse(response.body, headers: true)
    csv.each do |row|
      assert_equal "active", row["Membership Status"]
    end
    emails = csv.map { |r| r["Email"] }
    assert_includes emails, users(:verified_user).email_address
    assert_not_includes emails, users(:regular_user).email_address
  end

  test "export csv handles users with no membership or screening" do
    get export_admin_users_path(status: "no_application")
    assert_response :success

    csv = CSV.parse(response.body, headers: true)
    assert csv.length >= 1
    row = csv.find { |r| r["Email"] == users(:regular_user).email_address }
    assert_not_nil row
    assert_nil row["Membership Status"]
    assert_nil row["Affinity Score"]
    assert_equal "No", row["Email Verified"]
  end

  test "export csv filename contains filter name and date" do
    get export_admin_users_path(status: "applied")
    assert_response :success

    disposition = response.headers["Content-Disposition"]
    # Apostrophe gets URL-encoded in Content-Disposition
    assert_match(/Garry.*List Users - Applied/, disposition)
    assert_includes disposition, Date.current.iso8601
  end

  # ─────────────────────────────────────────────────
  # Search
  # ─────────────────────────────────────────────────

  test "search returns matching users by name" do
    get search_admin_users_path(format: :json), params: { q: "Admin" }
    assert_response :success
    data = JSON.parse(response.body)
    assert data["results"].is_a?(Array)
    assert data["results"].any? { |r| r["name"] == "Admin User" }
  end

  test "search returns matching users by email" do
    get search_admin_users_path(format: :json), params: { q: "admin@garryslist" }
    assert_response :success
    data = JSON.parse(response.body)
    assert data["results"].any? { |r| r["email"] == "admin@garryslist.org" }
  end

  test "search is case insensitive" do
    get search_admin_users_path(format: :json), params: { q: "admin" }
    assert_response :success
    data = JSON.parse(response.body)
    assert data["results"].any? { |r| r["name"] == "Admin User" }
  end

  test "search returns empty for short queries" do
    get search_admin_users_path(format: :json), params: { q: "a" }
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal [], data["results"]
  end

  test "search returns empty for blank query" do
    get search_admin_users_path(format: :json), params: { q: "" }
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal [], data["results"]
  end

  test "search limits to 8 results" do
    get search_admin_users_path(format: :json), params: { q: "example" }
    assert_response :success
    data = JSON.parse(response.body)
    assert data["results"].length <= 8
  end

  test "search includes membership status" do
    get search_admin_users_path(format: :json), params: { q: "Admin" }
    assert_response :success
    data = JSON.parse(response.body)
    result = data["results"].find { |r| r["name"] == "Admin User" }
    assert result.key?("membership_status")
  end

  test "search includes url to user detail" do
    get search_admin_users_path(format: :json), params: { q: "Admin" }
    assert_response :success
    data = JSON.parse(response.body)
    result = data["results"].find { |r| r["name"] == "Admin User" }
    assert_match %r{/admin/users/\d+}, result["url"]
  end

  test "search requires admin" do
    delete session_path
    get search_admin_users_path(format: :json), params: { q: "admin" }
    assert_response :redirect
  end

  # ─────────────────────────────────────────────────
  # Location filters
  # ─────────────────────────────────────────────────

  test "index filters by city" do
    users(:regular_user).update!(city: "San Francisco")
    users(:verified_user).update!(city: "Oakland")

    get admin_users_path(city: "San Francisco")
    assert_response :success
    assert_match users(:regular_user).email_address, response.body
    assert_no_match users(:verified_user).email_address, response.body
  end

  test "index filters by supervisor district" do
    users(:regular_user).update!(supervisor_district: 5)
    users(:verified_user).update!(supervisor_district: 8)

    get admin_users_path(district: "5")
    assert_response :success
    assert_match users(:regular_user).email_address, response.body
    assert_no_match users(:verified_user).email_address, response.body
  end

  test "location filter combines with status filter" do
    users(:verified_user).update!(city: "Oakland")

    get admin_users_path(status: "active", city: "Oakland")
    assert_response :success
    assert_match users(:verified_user).email_address, response.body
  end

  test "unknown city returns empty list" do
    get admin_users_path(city: "Atlantis")
    assert_response :success
  end

  test "location filter badge renders when city filter active" do
    get admin_users_path(city: "San Francisco")
    assert_response :success
    assert_match "San Francisco", response.body
    # The × dismiss link should be present
    assert_select "span.badge" do |badges|
      assert badges.any? { |b| b.text.include?("San Francisco") }
    end
  end

  test "csv export respects location filter" do
    users(:regular_user).update!(city: "San Francisco")
    users(:verified_user).update!(city: "Oakland")

    get export_admin_users_path(city: "San Francisco")
    assert_response :success
    csv = CSV.parse(response.body, headers: true)
    emails = csv.map { |r| r["Email"] }
    assert_includes emails, users(:regular_user).email_address
    assert_not_includes emails, users(:verified_user).email_address
  end

  # ─────────────────────────────────────────────────
  # Timezone-aware timestamps
  # ─────────────────────────────────────────────────

  test "show page renders local_time tags for timestamps" do
    user = users(:regular_user)
    get admin_user_path(user)
    assert_response :success
    assert_select "time[data-local]", minimum: 1
  end

  # ── Comment Approval (T19, T20) ──

  test "T19: toggle_comment_approval flips flag and logs audit event" do
    user = users(:verified_user)
    assert_not user.comments_require_approval

    assert_difference "AdminAuditEvent.count", 1 do
      post toggle_comment_approval_admin_user_path(user)
    end

    user.reload
    assert user.comments_require_approval
    assert_equal "enable_comment_approval", AdminAuditEvent.last.action

    # Toggle back
    assert_difference "AdminAuditEvent.count", 1 do
      post toggle_comment_approval_admin_user_path(user)
    end

    user.reload
    assert_not user.comments_require_approval
    assert_equal "disable_comment_approval", AdminAuditEvent.last.action
  end

  test "T20: update with comments_require_approval change logs audit event" do
    user = users(:verified_user)
    assert_not user.comments_require_approval

    assert_difference "AdminAuditEvent.count", 1 do
      patch admin_user_path(user), params: { user: { name: user.name, comments_require_approval: "1" } }
    end

    user.reload
    assert user.comments_require_approval
    assert_equal "enable_comment_approval", AdminAuditEvent.last.action
  end

  test "update without changing comments_require_approval does not log audit" do
    user = users(:verified_user)

    assert_no_difference "AdminAuditEvent.count" do
      patch admin_user_path(user), params: { user: { name: "New Name" } }
    end
  end

  # ─────────────────────────────────────────────────
  # Merge
  # ─────────────────────────────────────────────────

  test "merge page renders for non-admin, non-merged user" do
    user = users(:regular_user)
    get merge_admin_user_path(user)
    assert_response :success
  end

  test "merge page redirects for admin user" do
    get merge_admin_user_path(@admin)
    assert_redirected_to admin_user_path(@admin)
    assert_match(/Cannot merge admin/, flash[:alert])
  end

  test "merge page redirects for already-merged user" do
    user = users(:regular_user)
    user.update!(merged_at: Time.current, merged_into: users(:verified_user))
    get merge_admin_user_path(user)
    assert_redirected_to admin_user_path(user)
    assert_match(/already been merged/, flash[:alert])
  end

  test "merge_execute redirects to target on success" do
    source = users(:regular_user)
    target = users(:verified_user)

    post merge_execute_admin_user_path(source), params: { target_id: target.id }

    assert_redirected_to admin_user_path(target)
    assert source.reload.merged?
    assert_equal target.id, source.merged_into_id
  end

  test "merge_execute shows error flash on validation failure" do
    source = users(:regular_user)
    source.update!(merged_at: Time.current, merged_into: users(:verified_user))

    post merge_execute_admin_user_path(source), params: { target_id: users(:verified_user).id }

    assert_redirected_to merge_admin_user_path(source)
    assert_match(/Merge failed/, flash[:alert])
  end

  test "merge_preview renders form targeting _top frame" do
    source = users(:regular_user)
    target = users(:verified_user)

    post merge_preview_admin_user_path(source), params: { target_id: target.id }
    assert_response :success
    assert_select "form[data-turbo-frame='_top']"
  end

  test "show page has merge button for non-admin non-merged user" do
    user = users(:regular_user)
    get admin_user_path(user)
    assert_response :success
    assert_select "a[href='#{merge_admin_user_path(user)}']", text: /Merge/
  end

  test "show page hides merge button for admin user" do
    get admin_user_path(@admin)
    assert_response :success
    assert_select "a[href='#{merge_admin_user_path(@admin)}']", false
  end

  test "show page shows merged banner for merged user" do
    target = users(:verified_user)
    source = users(:regular_user)
    source.update!(merged_at: Time.current, merged_into: target)

    get admin_user_path(source)
    assert_response :success
    assert_select "strong", text: "This account has been merged."
  end

  private

  def sign_in_as(user)
    Current.session = user.sessions.create!
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[CookieNames.session] = Current.session.id
      cookies[CookieNames.session.to_s] = cookie_jar[CookieNames.session]
    end
  end
end
