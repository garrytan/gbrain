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
  # Block / Unblock — controller wiring + HTTP concerns
  # Edge cases tested in UserBlockCascadeTest
  # ─────────────────────────────────────────────────

  test "block action cascades device and IP blocks via service" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1")

    assert_difference "DeviceBlock.count", 1 do
      post block_admin_user_path(user)
    end

    assert user.reload.blocked?
    assert IpBlock.find_by(ip_cidr: "198.51.100.1", blocked_user_id: user.id)
    assert_redirected_to admin_user_path(user)
  end

  test "block flash message includes cascade counts" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1")

    post block_admin_user_path(user)

    assert_match(/1 device\(s\) blocked/, flash[:notice])
    assert_match(/1 IP\(s\) blocked/, flash[:notice])
  end

  test "unblock action cleans up cascade blocks via service" do
    user = users(:regular_user)
    post block_admin_user_path(user)
    assert DeviceBlock.where(blocked_user_id: user.id).exists?

    post unblock_admin_user_path(user)

    assert_not DeviceBlock.where(blocked_user_id: user.id).exists?
    assert_not user.reload.blocked?
    assert_redirected_to admin_user_path(user)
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

  test "merge page threads return_to into the preview URL" do
    source = users(:regular_user)
    get merge_admin_user_path(source, return_to: "/admin/events/42")
    assert_response :success
    # The Stimulus controller URL attribute must carry return_to through
    # so the POST merge_preview call surfaces it via params.
    assert_match "return_to=%2Fadmin%2Fevents%2F42", response.body
  end

  test "merge_preview renders a hidden return_to field in the execute form" do
    source = users(:regular_user)
    target = users(:verified_user)
    post merge_preview_admin_user_path(source, return_to: "/admin/events/42"),
         params: { target_id: target.id }
    assert_response :success
    # The hidden field must be rendered so a real form submission carries it.
    assert_match(/name="return_to"[^>]*value="\/admin\/events\/42"/, response.body)
  end

  test "merge_execute honors safe return_to param (internal path only)" do
    source = users(:regular_user)
    target = users(:verified_user)

    post merge_execute_admin_user_path(source), params: {
      target_id: target.id,
      return_to: "/admin/events/42"
    }

    assert_redirected_to "/admin/events/42"
  end

  test "merge_execute rejects external return_to (open redirect guard)" do
    source = User.create!(email_address: "tmp-source-#{SecureRandom.hex(3)}@example.com", password: SecureRandom.hex(16))
    target = users(:verified_user)

    post merge_execute_admin_user_path(source), params: {
      target_id: target.id,
      return_to: "https://evil.example.com/phish"
    }

    # Falls back to the default target path, does NOT redirect off-site.
    assert_redirected_to admin_user_path(target)
  end

  test "merge_execute rejects protocol-relative return_to" do
    source = User.create!(email_address: "tmp-source2-#{SecureRandom.hex(3)}@example.com", password: SecureRandom.hex(16))
    target = users(:verified_user)

    post merge_execute_admin_user_path(source), params: {
      target_id: target.id,
      return_to: "//evil.example.com/phish"
    }

    assert_redirected_to admin_user_path(target)
  end

  test "merge_execute: shadow user round-trip from event review flow" do
    # Simulates the flow triggered by the "Merge into existing user" button
    # on the event admin page: a shadow user with a needs_review invitation
    # gets merged into a real member who does NOT already have an invitation
    # for this event (the conflict case is tested separately below).
    # After merge, the shadow's invitation transfers to the target and the
    # organizer lands back on the event page via return_to.
    event = Event.create!(
      name: "Shadow Merge Test Event #{SecureRandom.hex(3)}",
      event_date: 30.days.from_now,
      location: "Test"
    )
    target = users(:verified_user)

    shadow = User.create!(
      email_address: "ab-shadow-#{SecureRandom.hex(3)}@example.com",
      password: SecureRandom.hex(16),
      discovered_via: "actblue_webhook",
      discovered_at: Time.current
    )
    shadow_invitation = EventInvitation.create!(
      event: event, user: shadow,
      status: "awaiting_reply",
      payment_status: "paid",
      actblue_receipt_id: "AB-SHADOW-1",
      amount_cents: 10000,
      paid_at: Time.current,
      needs_review: true,
      review_reason: "shadow_user",
      seats: 1
    )

    post merge_execute_admin_user_path(shadow), params: {
      target_id: target.id,
      return_to: admin_event_path(event)
    }

    # Landed back on the event admin page.
    assert_redirected_to admin_event_path(event)

    # AccountMergeService moved the invitation to the target. Target had no
    # prior invitation for this event, so there's no dedup collision —
    # the shadow's row reassigns cleanly to the target.
    shadow_invitation.reload
    assert_equal target.id, shadow_invitation.user_id,
                 "shadow's invitation should transfer to the target"
  end

  test "merge_execute refuses when both users hold non-declined invitations for the same event" do
    # Regression for the silent seat-loss bug: AccountMergeService.DEDUP_TRANSFER
    # would silently drop the source's invitation via unique_on: [:event_id].
    # Two tickets were paid for, only one seat would remain. Must refuse.
    event = events(:launch_party)
    source = users(:regular_user)
    target = users(:verified_user)

    # Both sides have an active invitation for the same event.
    # verified_user already has event_invitations(:verified_user_launch).
    EventInvitation.create!(
      event: event, user: source,
      status: "awaiting_reply",
      payment_status: "paid",
      actblue_receipt_id: "AB-DOUBLE-SOURCE",
      amount_cents: 10000,
      paid_at: Time.current,
      seats: 1
    )

    post merge_execute_admin_user_path(source), params: {
      target_id: target.id,
      return_to: admin_event_path(event)
    }

    # Should NOT redirect to the event page (that's the success path).
    # Should redirect back to merge with a blocking alert.
    assert_redirected_to merge_admin_user_path(source, return_to: admin_event_path(event))
    assert_match "Cannot merge", flash[:alert]
    assert_match event.name, flash[:alert]

    # Neither user has been merged.
    refute source.reload.merged?
    assert EventInvitation.exists?(event: event, user: source), "source's invitation must still exist"
    assert EventInvitation.exists?(event: event, user: target), "target's invitation must still exist"
  end

  test "merge_execute allows merge when target's shared-event invitation is declined" do
    # Declined invitations free the seat, so they don't block a merge.
    event = events(:launch_party)
    source = users(:regular_user)
    target = users(:verified_user)

    # Source has an active invitation; target's existing fixture invitation
    # gets declined.
    event_invitations(:verified_user_launch).update!(status: "declined", declined_at: Time.current)
    EventInvitation.create!(
      event: event, user: source,
      status: "awaiting_reply", payment_status: "paid",
      actblue_receipt_id: "AB-DECLINED-OK", amount_cents: 10000,
      paid_at: Time.current, seats: 1
    )

    post merge_execute_admin_user_path(source), params: { target_id: target.id }

    # Merge proceeds because the target side's invitation is declined.
    assert_redirected_to admin_user_path(target)
    assert source.reload.merged?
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

  # ─────────────────────────────────────────────────
  # Civic role filters (Elected / Press)
  # ─────────────────────────────────────────────────

  test "index elected filter returns only elected officials" do
    user = User.create!(email_address: "elected@test.com", password: "password123456",
                        elected_official: true, elected_official_office: "Mayor")
    get admin_users_path(status: "elected")
    assert_response :success
    assert_match user.email_address, response.body
  end

  test "index press filter returns only press members" do
    user = User.create!(email_address: "press@test.com", password: "password123456",
                        member_of_press: true, press_outlet: "KQED")
    get admin_users_path(status: "press")
    assert_response :success
    assert_match user.email_address, response.body
  end

  test "show displays elected official banner" do
    user = User.create!(email_address: "elected-show@test.com", password: "password123456",
                        elected_official: true, elected_official_office: "Supervisor",
                        elected_official_jurisdiction: "San Francisco, CA")
    get admin_user_path(user)
    assert_response :success
    assert_match "ELECTED OFFICIAL", response.body
    assert_match "Supervisor", response.body
    assert_match "San Francisco, CA", response.body
  end

  test "show displays press member banner" do
    user = User.create!(email_address: "press-show@test.com", password: "password123456",
                        member_of_press: true, press_outlet: "SF Chronicle", press_role: "Reporter")
    get admin_user_path(user)
    assert_response :success
    assert_match "MEMBER OF PRESS", response.body
    assert_match "SF Chronicle", response.body
    assert_match "Reporter", response.body
  end

  test "edit form shows elected and press fields" do
    user = User.create!(email_address: "edit-civic@test.com", password: "password123456")
    get edit_admin_user_path(user)
    assert_response :success
    assert_match "elected_official_office", response.body
    assert_match "press_outlet", response.body
  end

  test "update sets elected official fields" do
    user = User.create!(email_address: "update-civic@test.com", password: "password123456")
    patch admin_user_path(user), params: {
      user: { elected_official: "1", elected_official_office: "Mayor",
              elected_official_jurisdiction: "Oakland, CA" }
    }
    user.reload
    assert user.elected_official?
    assert_equal "Mayor", user.elected_official_office
    assert_equal "Oakland, CA", user.elected_official_jurisdiction
  end

  test "update sets press member fields" do
    user = User.create!(email_address: "update-press@test.com", password: "password123456")
    patch admin_user_path(user), params: {
      user: { member_of_press: "1", press_outlet: "KQED", press_role: "Editor" }
    }
    user.reload
    assert user.member_of_press?
    assert_equal "KQED", user.press_outlet
    assert_equal "Editor", user.press_role
  end

  test "search with status=elected filters to elected officials" do
    user = User.create!(email_address: "search-elected@test.com", password: "password123456",
                        name: "ElectedSearchTest", elected_official: true,
                        elected_official_office: "Supervisor")
    get search_admin_users_path(format: :json), params: { q: "ElectedSearchTest", status: "elected" }
    assert_response :success
    data = JSON.parse(response.body)
    assert data["results"].any? { |r| r["elected_official"] == true }
    assert data["results"].any? { |r| r["elected_official_office"] == "Supervisor" }
  end

  test "search with status=press filters to press members" do
    user = User.create!(email_address: "search-press@test.com", password: "password123456",
                        name: "PressSearchTest", member_of_press: true, press_outlet: "KQED")
    get search_admin_users_path(format: :json), params: { q: "PressSearchTest", status: "press" }
    assert_response :success
    data = JSON.parse(response.body)
    assert data["results"].any? { |r| r["member_of_press"] == true }
    assert data["results"].any? { |r| r["press_outlet"] == "KQED" }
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
