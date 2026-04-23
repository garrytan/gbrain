require "test_helper"

class Admin::MembershipsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    # Create a regular user with an applied membership
    @user = users(:regular_user)
    long_text = "a" * 140
    @membership = @user.create_membership!(
      status: "applied",
      location: "San Francisco, CA",
      civic_issues: "Housing",
      civic_engagement: "Voted",
      why_join: "I want to help",
      grew_up: long_text,
      civic_anger_story: long_text,
      most_broken: long_text,
      influential_leader: long_text,
      applied_at: Time.current
    )
  end

  # ============================================
  # Index
  # ============================================

  test "index shows applied memberships by default" do
    get admin_memberships_path
    assert_response :success
  end

  test "index filters by status param" do
    get admin_memberships_path(status: "active")
    assert_response :success
  end

  test "index review links use membership-ID anchor format" do
    get admin_memberships_path
    assert_response :success
    assert_select "a[href*='membership-#{@membership.id}']"
    assert_no_match(/anchor=m\d/, response.body)
  end

  test "index shows affinity score when screening exists" do
    screening = ApplicantScreening.create!(
      user: @user,
      affinity_score: 72,
      affinity_reasoning: "Strong YIMBY founder with civic engagement",
      screening_status: "completed",
      screened_at: Time.current
    )
    get admin_memberships_path
    assert_response :success
    assert_select "span", text: "72"
  end

  test "index shows dash when no screening exists" do
    get admin_memberships_path
    assert_response :success
    # The em-dash for missing screening
    assert_match(/mdash/, response.body)
  end

  # ============================================
  # Show
  # ============================================

  test "show renders membership details" do
    get admin_membership_path(@membership)
    assert_response :success
  end

  test "show review link uses membership-ID anchor format" do
    get admin_membership_path(@membership)
    assert_response :success
    assert_select "a[href*='membership-#{@membership.id}']"
  end

  test "show displays unreject button for rejected membership" do
    @membership.reject!
    get admin_membership_path(@membership)
    assert_response :success
    assert_select "button", text: "Unreject"
  end

  # ============================================
  # Approve / Reject / Grant Lifetime
  # ============================================

  test "approve changes status to approved" do
    assert_difference "AdminAuditEvent.count", 1 do
      post approve_admin_membership_path(@membership)
    end
    assert_redirected_to admin_memberships_path
    assert_equal "approved", @membership.reload.status
    assert_equal "approve_membership", AdminAuditEvent.last.action
  end

  test "reject changes status to rejected" do
    assert_difference "AdminAuditEvent.count", 1 do
      post reject_admin_membership_path(@membership)
    end
    assert_redirected_to admin_memberships_path
    assert_equal "rejected", @membership.reload.status
    assert_equal "reject_membership", AdminAuditEvent.last.action
  end

  test "grant_lifetime activates with lifetime type" do
    @membership.approve!
    assert_difference "AdminAuditEvent.count", 1 do
      post grant_lifetime_admin_membership_path(@membership)
    end
    assert_redirected_to admin_membership_path(@membership)
    @membership.reload
    assert_equal "active", @membership.status
    assert_equal "lifetime", @membership.membership_type
    assert_equal "grant_lifetime", AdminAuditEvent.last.action
  end

  test "unapprove reverts approved to applied" do
    @membership.approve!
    assert_equal "approved", @membership.reload.status

    post unapprove_admin_membership_path(@membership)
    assert_redirected_to admin_membership_path(@membership)
    @membership.reload
    assert_equal "applied", @membership.status
    assert_nil @membership.approved_at
  end

  test "unapprove on non-approved membership redirects with alert" do
    assert_equal "applied", @membership.status

    post unapprove_admin_membership_path(@membership)
    assert_redirected_to admin_membership_path(@membership)
    assert_match(/cannot unapprove/i, flash[:alert])
    assert_equal "applied", @membership.reload.status
  end

  # ============================================
  # Unreject
  # ============================================

  test "unreject reverts rejected to applied" do
    @membership.reject!
    assert_equal "rejected", @membership.reload.status

    post unreject_admin_membership_path(@membership)
    assert_redirected_to admin_membership_path(@membership)
    @membership.reload
    assert_equal "applied", @membership.status
    assert_nil @membership.rejected_at
  end

  test "unreject on non-rejected membership redirects with alert" do
    assert_equal "applied", @membership.status

    post unreject_admin_membership_path(@membership)
    assert_redirected_to admin_membership_path(@membership)
    assert_match(/cannot unreject/i, flash[:alert])
    assert_equal "applied", @membership.reload.status
  end

  test "unreject via JSON returns status" do
    @membership.reject!
    post unreject_admin_membership_path(@membership), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "applied", data["status"]
  end

  test "unreject via JSON on non-rejected returns error" do
    post unreject_admin_membership_path(@membership), as: :json
    assert_response :unprocessable_entity

    data = JSON.parse(response.body)
    assert_match(/cannot unreject/i, data["error"])
  end

  # ============================================
  # Resync X
  # ============================================

  test "resync_x clears X snapshot and runs screening inline" do
    screening = @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: { "x" => { "profile" => { "username" => "old" }, "tweets" => [] }, "linkedin" => { "name" => "Keep" } }
    )
    @user.social_connections.create!(provider: "x", uid: "123", username: "testuser", verified_at: Time.current)

    # Stub LLM for scoring step
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{ name: "score_applicant", input: { affinity_score: 42, reasoning: "Test", flags: [], recommendation: "approve" } }]
    })

    post resync_x_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "X data resynced successfully.", flash[:notice]

    screening.reload
    assert_equal "completed", screening.screening_status
    assert_not_nil screening.screened_at

    # LinkedIn data should be preserved
    assert_equal "Keep", screening.profile_snapshot.dig("linkedin", "name")

    # ProcessingRun should be created
    run = ProcessingRun.where(user: @user, job_type: "ApplicantScreeningJob").last
    assert_not_nil run
    assert_equal "complete", run.status
  end

  test "resync_x without screening record redirects with alert" do
    post resync_x_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No screening record exists.", flash[:alert]
  end

  test "resync_x without X connection redirects with alert" do
    @user.create_applicant_screening!(screening_status: "completed", profile_snapshot: {})

    post resync_x_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No X account connected.", flash[:alert]
  end

  # ============================================
  # Resync LinkedIn
  # ============================================

  test "resync_linkedin clears LinkedIn snapshot and runs screening inline" do
    screening = @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: { "x" => { "profile" => { "username" => "keep" } }, "linkedin" => { "name" => "Old Data" } }
    )
    @user.social_connections.create!(provider: "linkedin", uid: "li_123", username: "testuser", verified_at: Time.current)

    # Stub LLM for scoring step
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{ name: "score_applicant", input: { affinity_score: 42, reasoning: "Test", flags: [], recommendation: "approve" } }]
    })

    post resync_linkedin_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "LinkedIn data resynced successfully.", flash[:notice]

    screening.reload
    assert_equal "completed", screening.screening_status
    assert_not_nil screening.screened_at

    # X data should be preserved
    assert_equal "keep", screening.profile_snapshot.dig("x", "profile", "username")

    # ProcessingRun should be created
    run = ProcessingRun.where(user: @user, job_type: "ApplicantScreeningJob").last
    assert_not_nil run
    assert_equal "complete", run.status
  end

  test "resync_linkedin without screening record redirects with alert" do
    post resync_linkedin_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No screening record exists.", flash[:alert]
  end

  test "resync_linkedin without LinkedIn connection redirects with alert" do
    @user.create_applicant_screening!(screening_status: "completed", profile_snapshot: {})

    post resync_linkedin_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No LinkedIn account connected.", flash[:alert]
  end

  # ============================================
  # Resync with soft-deleted connections
  # ============================================

  test "resync_x with only disconnected X shows alert" do
    @user.create_applicant_screening!(screening_status: "completed", profile_snapshot: {})
    @user.social_connections.create!(
      provider: "x", uid: "123", username: "testuser",
      verified_at: Time.current, disconnected_at: 1.day.ago
    )

    post resync_x_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No X account connected.", flash[:alert]
  end

  test "resync_linkedin with only disconnected LinkedIn shows alert" do
    @user.create_applicant_screening!(screening_status: "completed", profile_snapshot: {})
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123", username: "testuser",
      verified_at: Time.current, disconnected_at: 1.day.ago
    )

    post resync_linkedin_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No LinkedIn account connected.", flash[:alert]
  end

  test "resync_x succeeds when active X exists alongside disconnected X" do
    screening = @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: { "x" => { "profile" => { "username" => "old" } } }
    )
    # Disconnected old connection
    @user.social_connections.create!(
      provider: "x", uid: "old_123", username: "old_user",
      verified_at: 1.week.ago, disconnected_at: 1.day.ago
    )
    # Active current connection
    @user.social_connections.create!(
      provider: "x", uid: "current_123", username: "current_user",
      verified_at: Time.current
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{ name: "score_applicant", input: { affinity_score: 42, reasoning: "Test", flags: [], recommendation: "approve" } }]
    })

    post resync_x_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "X data resynced successfully.", flash[:notice]
  end

  # ============================================
  # LinkedIn profile display in show view
  # ============================================

  test "show displays CrustData enrichment with experience and education" do
    @user.create_applicant_screening!(
      screening_status: "completed",
      screened_at: Time.current,
      profile_snapshot: {
        "linkedin" => {
          "name" => "Jane Doe",
          "headline" => "VP Engineering at Acme",
          "summary" => "Building great products at scale",
          "location" => "San Francisco, CA",
          "email" => "jane@acme.com",
          "profile_picture_url" => "https://example.com/photo.jpg",
          "twitter_handle" => "janedoe",
          "num_of_connections" => 500,
          "skills" => ["Ruby", "Rails", "React"],
          "languages" => ["English", "Spanish"],
          "enrichment_strategy" => "profile_url",
          "strategies_tried" => [{ "strategy" => "profile_url", "input" => "https://linkedin.com/in/janedoe", "result" => "success" }],
          "current_employers" => [
            { "employee_title" => "VP Engineering", "employer_name" => "Acme", "start_date" => "2020-01-01T00:00:00+00:00", "end_date" => nil, "employee_description" => "Leading engineering" }
          ],
          "past_employers" => [
            { "employee_title" => "Senior Engineer", "employer_name" => "BigCo", "start_date" => "2015-06-01T00:00:00+00:00", "end_date" => "2019-12-01T00:00:00+00:00" }
          ],
          "education_background" => [
            { "institute_name" => "Stanford University", "degree_name" => "MS", "field_of_study" => "Computer Science" }
          ]
        }
      }
    )

    get admin_membership_path(@membership)
    assert_response :success

    assert_select "details summary", text: /LinkedIn profile/
    assert_select "details summary span", text: /CrustData \(profile_url\)/
    assert_select "img[src='https://example.com/photo.jpg']"
    assert_match "Jane Doe", response.body
    assert_match "VP Engineering at Acme", response.body
    assert_match "San Francisco, CA", response.body
    assert_match "jane@acme.com", response.body
    assert_match "Building great products at scale", response.body
    assert_match "@janedoe", response.body
    assert_match "500 connections", response.body
    assert_match "Ruby", response.body
    assert_match "English", response.body
    # CrustData employer format
    assert_match "VP Engineering", response.body
    assert_match "Acme", response.body
    assert_match "Senior Engineer", response.body
    assert_match "BigCo", response.body
    # CrustData education format
    assert_match "Stanford University", response.body
    assert_match "Computer Science", response.body
  end

  test "show displays OAuth fallback with limited data" do
    @user.create_applicant_screening!(
      screening_status: "completed",
      screened_at: Time.current,
      profile_snapshot: {
        "linkedin" => {
          "name" => "Garry Tan",
          "headline" => "President & CEO, Y Combinator",
          "email" => "me@garrytan.com",
          "picture" => "https://media.licdn.com/photo.jpg",
          "enrichment_strategy" => "oauth_fallback",
          "strategies_tried" => [
            { "strategy" => "email", "input" => "me@garrytan.com", "result" => "no_match" },
            { "strategy" => "profile_url", "input" => "https://linkedin.com/redirect/abc", "result" => "no_match" },
            { "strategy" => "oauth_fallback", "result" => "success" }
          ]
        }
      }
    )

    get admin_membership_path(@membership)
    assert_response :success

    assert_select "details summary span", text: /OAuth/
    assert_match "Garry Tan", response.body
    assert_match "President &amp; CEO, Y Combinator", response.body
    assert_match "me@garrytan.com", response.body
    # Per-strategy attempt details (in collapsed enrichment details)
    assert_match "email", response.body
    assert_match "oauth_fallback", response.body
    assert_match "&#10003;", response.body   # checkmark for success
    assert_match "&#10007;", response.body   # cross for no_match
  end

  test "show uses S3 avatar instead of snapshot URL when user has avatar attached" do
    # Attach a fake avatar to the user
    @user.avatar.attach(
      io: StringIO.new("fake image data"),
      filename: "avatar.jpg",
      content_type: "image/jpeg"
    )

    @user.create_applicant_screening!(
      screening_status: "completed",
      screened_at: Time.current,
      profile_snapshot: {
        "linkedin" => {
          "name" => "Jane Doe",
          "headline" => "VP Engineering",
          "profile_picture_url" => "https://expired-cdn.linkedin.com/photo.jpg",
          "enrichment_strategy" => "profile_url"
        }
      }
    )

    get admin_membership_path(@membership)
    assert_response :success

    # LinkedIn profile image should use ActiveStorage variant, not expired CDN URL
    assert_select "img[src*='expired-cdn']", false, "Should not use expired LinkedIn CDN URL for profile image"
    assert_select "img[src*='active_storage']"
  end

  test "show falls back to snapshot URL when user has no avatar" do
    @user.create_applicant_screening!(
      screening_status: "completed",
      screened_at: Time.current,
      profile_snapshot: {
        "linkedin" => {
          "name" => "Jane Doe",
          "headline" => "VP Engineering",
          "profile_picture_url" => "https://media.licdn.com/photo.jpg",
          "enrichment_strategy" => "profile_url"
        }
      }
    )

    get admin_membership_path(@membership)
    assert_response :success

    # Should fall back to snapshot URL when no avatar
    assert_select "img[src='https://media.licdn.com/photo.jpg']"
  end

  test "show displays LinkedIn error with strategies tried" do
    @user.create_applicant_screening!(
      screening_status: "completed",
      screened_at: Time.current,
      profile_snapshot: {
        "linkedin" => {
          "error" => "All enrichment strategies failed",
          "strategies_tried" => [
            { "strategy" => "email", "input" => "test@gmail.com", "result" => "no_match" },
            { "strategy" => "profile_url", "input" => "https://linkedin.com/redirect/abc", "result" => "error", "error" => "Invalid LinkedIn URL format" },
            { "strategy" => "oauth_fallback", "result" => "no_data" }
          ]
        }
      }
    )

    get admin_membership_path(@membership)
    assert_response :success

    assert_match "All enrichment strategies failed", response.body
    # Per-strategy attempt details in error display
    assert_match "email", response.body
    assert_match "no match", response.body
    assert_match "profile_url", response.body
    assert_match "Invalid LinkedIn URL format", response.body
    assert_match "oauth_fallback", response.body
    assert_match "no_data", response.body
  end

  # ============================================
  # Review (JSON endpoint for React)
  # ============================================

  test "review HTML renders React mount point" do
    get review_admin_memberships_path
    assert_response :success
    assert_select "[data-react-component='MembershipReviewer']"
    assert_select "[data-review-url]"
    assert_select "[data-csrf-token]"
  end

  test "review renders in fullscreen mode without sidebar" do
    get review_admin_memberships_path
    assert_response :success
    assert_select "body.admin-fullscreen"
    assert_select ".admin-fullscreen-bar"
    assert_select ".admin-fullscreen-bar a", text: /Back to Admin/
    assert_select ".admin-fullscreen-bar .page-title", text: "Membership Review"
    assert_select ".admin-sidebar", false, "Sidebar should not render in fullscreen mode"
  end

  test "review returns JSON with applied memberships" do
    get review_admin_memberships_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    assert data.key?("items"), "Response must have 'items' key"
    assert data.key?("counts"), "Response must have 'counts' key"
    assert data.key?("page"), "Response must have 'page' key"
    assert data.key?("has_more"), "Response must have 'has_more' key"

    items = data["items"]
    assert_kind_of Array, items
    assert items.any? { |m| m["id"] == @membership.id }

    item = items.find { |m| m["id"] == @membership.id }
    assert item.key?("id")
    assert item.key?("label")
    assert item.key?("sub_label")
    assert item.key?("status")
    assert item.key?("score")
  end

  test "review_detail JSON includes complete screening with flags as objects" do
    @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 55,
      affinity_reasoning: "Strong YIMBY alignment",
      admin_summary: "Tech founder, pro-housing, Oakland parent.",
      flags: [
        { "category" => "pro_housing", "severity" => "positive", "detail" => "Active YIMBY advocate" },
        { "category" => "social_media", "severity" => "low", "detail" => "Limited online presence" }
      ],
      profile_snapshot: {}
    )

    get review_detail_admin_membership_path(@membership, format: :json)
    assert_response :success

    entry = JSON.parse(response.body)
    assert_not_nil entry

    screening = entry["screening"]
    assert_not_nil screening
    assert_equal 55, screening["affinity_score"]
    assert_equal "Strong YIMBY alignment", screening["affinity_reasoning"]
    assert_equal "Tech founder, pro-housing, Oakland parent.", screening["admin_summary"]
    assert_includes %w[approve flag_for_review decline], screening["recommendation"]

    # Flags must be an array of objects with category/severity/detail
    flags = screening["flags"]
    assert_kind_of Array, flags
    assert_equal 2, flags.length
    flags.each do |flag|
      assert_kind_of Hash, flag, "Each flag must be a Hash, not a String"
      assert flag.key?("category"), "Flag missing 'category' key"
      assert flag.key?("severity"), "Flag missing 'severity' key"
      assert flag.key?("detail"), "Flag missing 'detail' key"
      assert_kind_of String, flag["detail"], "Flag detail must be a string"
    end
    assert_equal "Active YIMBY advocate", flags[0]["detail"]
  end

  test "review_detail JSON includes social connections with verified boolean" do
    @user.social_connections.create!(provider: "x", uid: "x_123", username: "testuser", verified_at: Time.current)
    @user.social_connections.create!(provider: "linkedin", uid: "li_456", username: "testlinkedin", verified_at: 2.days.ago)

    get review_detail_admin_membership_path(@membership, format: :json)
    entry = JSON.parse(response.body)

    scs = entry["social_connections"]
    assert_kind_of Array, scs
    assert_equal 2, scs.length

    scs.each do |sc|
      assert sc.key?("provider"), "Missing 'provider' key"
      assert sc.key?("username"), "Missing 'username' key"
      assert sc.key?("profile_url"), "Missing 'profile_url' key"
      assert sc.key?("verified"), "Missing 'verified' key"
      assert_includes [true, false], sc["verified"], "'verified' must be boolean"
    end

    scs.each do |sc|
      assert_equal true, sc["verified"], "All active social connections should be verified"
    end
  end

  test "review_detail JSON includes welcome email when present" do
    UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome to Garry's List!",
      generated_body: "Hi there, great to have you.",
      generated_at: Time.current
    )

    get review_detail_admin_membership_path(@membership, format: :json)
    entry = JSON.parse(response.body)

    we = entry["welcome_email"]
    assert_not_nil we
    assert we.key?("id")
    assert_equal "generated", we["status"]
    assert_equal "Welcome to Garry's List!", we["subject"]
    assert_equal "Hi there, great to have you.", we["body"]
  end

  test "review JSON includes approved memberships with queued welcome email" do
    # Simulate the "Approve & Queue" workflow: membership becomes approved,
    # welcome email status becomes "approved" (queued for sending)
    @membership.approve!
    UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "approved",
      approved_at: Time.current,
      generated_subject: "Welcome!",
      generated_body: "Hi there",
      final_subject: "Welcome!",
      final_body: "Hi there"
    )

    get review_admin_memberships_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    item = data["items"].find { |m| m["id"] == @membership.id }
    assert_not_nil item, "Approved membership should appear in review list"
    # The item status is derived (email status for to_review items with queued email = "approved")
    assert_equal "approved", item["status"]
  end

  test "review JSON includes membership status field" do
    get review_admin_memberships_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    item = data["items"].find { |m| m["id"] == @membership.id }
    assert_not_nil item
    # The derived status for an applied membership with no welcome email is "pending"
    assert_equal "pending", item["status"]
  end

  test "review list accepts filter param and returns filtered items" do
    # The default membership has no welcome email, so it's in "to_review"
    # Create a skipped membership to appear in the "skipped" filter
    other_user = User.create!(email_address: "skipped@example.com", password: "password123456")
    skipped = other_user.create_membership!(
      status: "applied",
      location: "Oakland, CA",
      civic_issues: "Transit",
      civic_engagement: "Voted",
      why_join: "Help",
      grew_up: "a" * 140,
      civic_anger_story: "a" * 140,
      most_broken: "a" * 140,
      influential_leader: "a" * 140,
      applied_at: Time.current,
      skipped_at: Time.current
    )

    get review_admin_memberships_path(format: :json, filter: "to_review")
    assert_response :success
    data = JSON.parse(response.body)
    ids = data["items"].map { |m| m["id"] }
    assert_includes ids, @membership.id
    assert_not_includes ids, skipped.id

    get review_admin_memberships_path(format: :json, filter: "skipped")
    assert_response :success
    data = JSON.parse(response.body)
    ids = data["items"].map { |m| m["id"] }
    assert_includes ids, skipped.id
    assert_not_includes ids, @membership.id
  end

  test "review list accepts q param and returns search results" do
    # Search by email address
    get review_admin_memberships_path(format: :json, q: @user.email_address)
    assert_response :success

    data = JSON.parse(response.body)
    assert data.key?("items")
    items = data["items"]
    assert items.any? { |m| m["id"] == @membership.id }

    # Search for something that won't match
    get review_admin_memberships_path(format: :json, q: "zzznomatch_xyz_9999")
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal 0, data["items"].length
  end

  test "review list returns proper counts" do
    get review_admin_memberships_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    counts = data["counts"]
    assert_kind_of Hash, counts
    assert counts.key?("to_review")
    assert counts.key?("skipped")
    assert counts.key?("sent")
    assert counts.key?("all")
    assert counts.key?("queued")
    assert counts.key?("skipped_only")
    assert counts.key?("bounced")
    assert counts.key?("sending")
    assert counts.key?("failed")
    assert counts.key?("ungenerated")
    # The setup membership is applied with no welcome email → to_review + ungenerated
    assert counts["to_review"] >= 1
    assert counts["ungenerated"] >= 1
  end

  test "review_detail JSON handles nil screening gracefully" do
    get review_detail_admin_membership_path(@membership, format: :json)
    entry = JSON.parse(response.body)
    assert_nil entry["screening"]
  end

  test "review_detail JSON includes delivery events and status fields" do
    welcome = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "sent",
      generated_subject: "Welcome!",
      generated_body: "Hi there, great to have you.",
      final_subject: "Welcome!",
      final_body: "Hi there, great to have you.",
      generated_at: 2.hours.ago,
      approved_at: 1.hour.ago,
      sent_at: 30.minutes.ago,
      sent_message_id: "re_test_abc123",
      retry_count: 1
    )
    @membership.approve!

    # Create delivery events linked by sent_message_id
    EmailEvent.create!(
      resend_email_id: "re_test_abc123",
      event_type: "delivered",
      email_address: @user.email_address,
      user: @user,
      payload: {}
    )
    EmailEvent.create!(
      resend_email_id: "re_test_abc123",
      event_type: "opened",
      email_address: @user.email_address,
      user: @user,
      payload: {}
    )

    get review_detail_admin_membership_path(@membership, format: :json)
    assert_response :success

    entry = JSON.parse(response.body)
    assert_not_nil entry

    we = entry["welcome_email"]
    assert_not_nil we
    assert_not_nil we["generated_at"]
    assert_not_nil we["approved_at"]
    assert_not_nil we["sent_at"]
    assert_equal "re_test_abc123", we["sent_message_id"]
    assert_equal 1, we["retry_count"]

    events = we["delivery_events"]
    assert_kind_of Array, events
    assert_equal 2, events.length
    assert_equal "delivered", events[0]["event_type"]
    assert_equal "opened", events[1]["event_type"]
    events.each { |e| assert e.key?("at"), "Each event must have 'at' timestamp" }
  end

  test "review_detail JSON includes error_message for failed welcome email" do
    UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "failed",
      generated_subject: "Welcome!",
      generated_body: "Hi there",
      error_message: "Resend::Error::RateLimitExceededError: Too many requests",
      retry_count: 5,
      generated_at: Time.current
    )

    get review_detail_admin_membership_path(@membership, format: :json)
    entry = JSON.parse(response.body)

    we = entry["welcome_email"]
    assert_not_nil we
    assert_equal "failed", we["status"]
    assert_equal "Resend::Error::RateLimitExceededError: Too many requests", we["error_message"]
    assert_equal 5, we["retry_count"]
    assert_equal [], we["delivery_events"]
  end

  test "review_detail JSON handles empty flags gracefully" do
    @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 30,
      flags: [],
      profile_snapshot: {}
    )

    get review_detail_admin_membership_path(@membership, format: :json)
    entry = JSON.parse(response.body)
    assert_equal [], entry["screening"]["flags"]
  end

  test "approve via JSON returns status" do
    post approve_admin_membership_path(@membership), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "approved", data["status"]
    assert_equal "approved", @membership.reload.status
  end

  test "reject via JSON returns status" do
    post reject_admin_membership_path(@membership), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "rejected", data["status"]
  end

  # ============================================
  # Regenerate Welcome
  # ============================================

  test "regenerate_welcome queues job" do
    assert_enqueued_with(job: WelcomeEmailGenerationJob) do
      post regenerate_welcome_admin_membership_path(@membership)
    end
    assert_redirected_to admin_membership_path(@membership)
  end

  test "approve with send_welcome enqueues WelcomeMailJob" do
    welcome = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Hi there",
      generated_at: Time.current
    )

    assert_enqueued_with(job: WelcomeMailJob) do
      post approve_admin_membership_path(@membership), params: { send_welcome: true }, as: :json
    end
    assert_response :success

    welcome.reload
    assert_equal "approved", welcome.status
  end

  test "approve with edits saves final_body and computes diff" do
    welcome = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Hi there, welcome to the community.",
      generated_at: Time.current
    )

    post approve_admin_membership_path(@membership), params: {
      send_welcome: true,
      final_subject: "Welcome, friend!",
      final_body: "Regular, welcome to our amazing community."
    }, as: :json
    assert_response :success

    welcome.reload
    assert_equal "approved", welcome.status
    assert_equal "Welcome, friend!", welcome.final_subject
    assert_equal "Regular, welcome to our amazing community.", welcome.final_body
    assert welcome.edited?
    assert_not_nil welcome.diff
  end

  test "approve without edits populates final fields from generated" do
    welcome = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Hi there",
      generated_at: Time.current
    )

    post approve_admin_membership_path(@membership), params: { send_welcome: true }, as: :json
    assert_response :success

    welcome.reload
    assert_equal "Welcome!", welcome.final_subject
    assert_equal "Hi there", welcome.final_body
  end

  test "review_detail JSON includes edit fields for welcome email" do
    UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Hi there, great to have you.",
      final_subject: "Welcome, friend!",
      final_body: "Hi there, great to have you aboard.",
      diff: "- great to have you.\n+ great to have you aboard.",
      generated_at: Time.current
    )

    get review_detail_admin_membership_path(@membership, format: :json)
    entry = JSON.parse(response.body)

    we = entry["welcome_email"]
    assert_not_nil we
    assert_equal "Welcome!", we["generated_subject"]
    assert_equal "Hi there, great to have you.", we["generated_body"]
    assert_equal "Welcome, friend!", we["final_subject"]
    assert_equal "Hi there, great to have you aboard.", we["final_body"]
    assert_equal true, we["edited"]
    assert_not_nil we["diff"]
  end

  test "regenerate_welcome after edit passes previous diff" do
    welcome = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Hi there",
      final_body: "Hi there, fixed.",
      diff: "- Hi there\n+ Hi there, fixed.",
      generated_at: Time.current
    )

    assert_enqueued_with(job: WelcomeEmailGenerationJob) do
      post regenerate_welcome_admin_membership_path(@membership), as: :json
    end
    assert_response :success

    # Verify corrections were passed to the job
    job = enqueued_jobs.last
    assert_equal "- Hi there\n+ Hi there, fixed.", job[:args].last["corrections"]
  end

  # ============================================
  # Regenerate Welcome: placeholder creation
  # ============================================

  test "regenerate_welcome creates generating placeholder" do
    post regenerate_welcome_admin_membership_path(@membership), as: :json
    assert_response :success

    email = @user.welcome_emails.last
    assert_not_nil email
    assert_equal "generating", email.status
    assert_equal "welcome", email.email_type
  end

  test "regenerate_welcome preserves sent emails" do
    sent = UserEmail.create!(
      user: @user, email_type: "welcome", status: "sent",
      generated_subject: "Sent", generated_body: "Already sent",
      generated_at: Time.current, sent_at: Time.current
    )

    post regenerate_welcome_admin_membership_path(@membership), as: :json
    assert_response :success

    # Sent email preserved
    assert UserEmail.exists?(sent.id)
    # New generating placeholder created
    assert_equal 2, @user.welcome_emails.count
    assert_equal "generating", @user.welcome_emails.order(:created_at).last.status
  end

  # ============================================
  # Batch Generate Welcome
  # ============================================

  test "batch_generate_welcome queues jobs for users without welcome emails" do
    # Create a second applied user
    user2 = User.create!(email_address: "batch2@example.com", password: "password123456")
    user2.create_membership!(
      status: "applied", location: "Oakland", why_join: "Civic", civic_issues: "Transit",
      civic_engagement: "Voted", grew_up: "a" * 140, civic_anger_story: "a" * 140,
      most_broken: "a" * 140, influential_leader: "a" * 140, applied_at: Time.current
    )

    assert_enqueued_jobs 2, only: WelcomeEmailGenerationJob do
      post batch_generate_welcome_admin_memberships_path, as: :json
    end

    data = JSON.parse(response.body)
    assert_equal 2, data["queued"]

    # Both should have generating placeholders
    assert_equal "generating", @user.welcome_emails.last.status
    assert_equal "generating", user2.welcome_emails.last.status
  end

  test "batch_generate_welcome skips users who already have welcome emails" do
    UserEmail.create!(
      user: @user, email_type: "welcome", status: "generated",
      generated_subject: "Exists", generated_body: "Already there",
      generated_at: Time.current
    )

    assert_enqueued_jobs 0, only: WelcomeEmailGenerationJob do
      post batch_generate_welcome_admin_memberships_path, as: :json
    end

    data = JSON.parse(response.body)
    assert_equal 0, data["queued"]
  end

  test "batch_generate_welcome returns JSON with queued count" do
    post batch_generate_welcome_admin_memberships_path, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert data.key?("queued")
    assert_kind_of Integer, data["queued"]
  end

  # ============================================
  # Batch Regenerate Welcome
  # ============================================

  test "batch_regenerate_welcome queues jobs for all applied memberships" do
    # Give user an existing welcome email
    UserEmail.create!(
      user: @user, email_type: "welcome", status: "generated",
      generated_subject: "Old", generated_body: "Old body",
      generated_at: Time.current
    )

    applied_count = Membership.where(status: "applied").count
    assert_enqueued_jobs applied_count, only: WelcomeEmailGenerationJob do
      post batch_regenerate_welcome_admin_memberships_path, as: :json
    end

    data = JSON.parse(response.body)
    assert_equal applied_count, data["queued"]

    # Old email destroyed, new placeholder created
    assert_equal 1, @user.welcome_emails.count
    assert_equal "generating", @user.welcome_emails.last.status
  end

  test "batch_regenerate_welcome preserves sent emails" do
    sent = UserEmail.create!(
      user: @user, email_type: "welcome", status: "sent",
      generated_subject: "Sent", generated_body: "Sent body",
      generated_at: Time.current, sent_at: Time.current
    )

    post batch_regenerate_welcome_admin_memberships_path, as: :json
    assert_response :success

    # Sent email preserved
    assert UserEmail.exists?(sent.id)
    # New generating placeholder created alongside
    emails = @user.welcome_emails.order(:created_at)
    assert_equal 2, emails.count
    assert_equal "sent", emails.first.status
    assert_equal "generating", emails.last.status
  end

  test "batch_regenerate_welcome passes previous diff as corrections" do
    UserEmail.create!(
      user: @user, email_type: "welcome", status: "generated",
      generated_subject: "Old", generated_body: "Old body",
      final_body: "Edited body", diff: "- Old body\n+ Edited body",
      generated_at: Time.current
    )

    assert_enqueued_with(job: WelcomeEmailGenerationJob) do
      post batch_regenerate_welcome_admin_memberships_path, as: :json
    end

    job = enqueued_jobs.find { |j| j[:args]&.first == @user.id }
    assert_equal "- Old body\n+ Edited body", job[:args].last["corrections"]
  end

  # ============================================
  # Auth: non-admin cannot access
  # ============================================

  # ============================================
  # Cross-person contamination guard (welcome_email_id scoping)
  # ============================================

  test "approve saves final_body edits regardless of name content" do
    welcome = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Regular, welcome to the community.",
      generated_at: Time.current
    )

    # Cross-person contamination is prevented by welcome_email_id scoping,
    # not by checking for the user's name in the body. Body edits with any
    # content (including nicknames, different casing) should succeed.
    post approve_admin_membership_path(@membership), params: {
      send_welcome: true,
      welcome_email_id: welcome.id,
      final_body: "Hey friend, your essay about housing resonated with me."
    }, as: :json

    assert_response :success
    welcome.reload
    assert_equal "approved", welcome.status
    assert_equal "Hey friend, your essay about housing resonated with me.", welcome.final_body
  end

  test "approve with welcome_email_id uses that specific email" do
    welcome = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Regular, welcome to the community.",
      generated_at: Time.current
    )

    post approve_admin_membership_path(@membership), params: {
      send_welcome: true,
      welcome_email_id: welcome.id
    }, as: :json

    assert_response :success
    welcome.reload
    assert_equal "approved", welcome.status
  end

  test "approve rejects welcome_email_id belonging to another user" do
    other_user = User.create!(name: "Other Person", email_address: "other@example.com", password: "password123")
    other_welcome = UserEmail.create!(
      user: other_user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Other, welcome!",
      generated_at: Time.current
    )

    # Also create a welcome email for the actual user so the flow has something
    UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Regular, welcome!",
      generated_at: Time.current
    )

    post approve_admin_membership_path(@membership), params: {
      send_welcome: true,
      welcome_email_id: other_welcome.id
    }, as: :json

    assert_response :unprocessable_entity
    body = JSON.parse(response.body)
    assert_includes body["error"], "does not belong to this applicant"

    # Other user's email should not have been touched
    other_welcome.reload
    assert_equal "generated", other_welcome.status
  end

  # ============================================
  # Queue Welcome (approve without sending)
  # ============================================

  test "queue_welcome sets status to approved without enqueuing WelcomeMailJob" do
    welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "generated",
      generated_subject: "Welcome #{@user.first_name}",
      generated_body: "Hi #{@user.first_name}, welcome to the list."
    )

    assert_no_enqueued_jobs(only: WelcomeMailJob) do
      post approve_admin_membership_path(@membership),
        params: { queue_welcome: true, welcome_email_id: welcome.id },
        as: :json
    end

    assert_response :success
    welcome.reload
    assert_equal "approved", welcome.status
    assert_not_nil welcome.approved_at
    assert_equal welcome.generated_subject, welcome.final_subject
    assert_equal welcome.generated_body, welcome.final_body
  end

  test "send_welcome (without queue) enqueues WelcomeMailJob" do
    welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "generated",
      generated_subject: "Welcome #{@user.first_name}",
      generated_body: "Hi #{@user.first_name}, welcome to the list."
    )

    assert_enqueued_with(job: WelcomeMailJob, args: [welcome.id]) do
      post approve_admin_membership_path(@membership),
        params: { send_welcome: true, welcome_email_id: welcome.id },
        as: :json
    end

    assert_response :success
    welcome.reload
    assert_equal "approved", welcome.status
  end

  test "queue_welcome saves edits and computes diff without enqueuing WelcomeMailJob" do
    welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "generated",
      generated_subject: "Welcome #{@user.first_name}",
      generated_body: "Hi #{@user.first_name}, welcome to the list."
    )

    edited_body = "Hi #{@user.first_name}, really glad you joined!"

    assert_no_enqueued_jobs(only: WelcomeMailJob) do
      post approve_admin_membership_path(@membership),
        params: {
          queue_welcome: true, welcome_email_id: welcome.id,
          final_body: edited_body
        },
        as: :json
    end

    assert_response :success
    welcome.reload
    assert_equal "approved", welcome.status
    assert_equal edited_body, welcome.final_body
    assert_not_nil welcome.diff
  end

  # ============================================
  # Send Queued Welcomes (batch send)
  # ============================================

  test "send_queued_welcomes sends via batch sender and marks sent" do
    w1 = UserEmail.create!(
      user: @user, email_type: "welcome", status: "approved",
      approved_at: Time.current,
      generated_subject: "Welcome #{@user.first_name}",
      generated_body: "Hi #{@user.first_name}, welcome.",
      final_subject: "Welcome #{@user.first_name}",
      final_body: "Hi #{@user.first_name}, welcome."
    )

    # Stub batch sender to mark sent directly
    batch_results = { sent: 1, failed: 0, skipped: 0, errors: [] }
    ResendBatchSender.any_instance.stubs(:send_batch!).returns(batch_results)

    post send_queued_welcomes_admin_memberships_path, as: :json

    assert_response :success
    body = JSON.parse(response.body)
    assert_equal 1, body["sent"]
  end

  test "send_queued_welcomes with no approved emails returns zero" do
    post send_queued_welcomes_admin_memberships_path, as: :json

    assert_response :success
    body = JSON.parse(response.body)
    assert_equal 0, body["sent"]
  end

  # ============================================
  # Retry Failed Welcomes
  # ============================================

  test "retry_failed_welcomes resets and resends failed emails" do
    failed = UserEmail.create!(
      user: @user, email_type: "welcome", status: "failed",
      failed_stage: "sending", error_message: "RateLimitExceeded", retry_count: 5,
      generated_subject: "Welcome", generated_body: "Hi",
      user_context: "{}", post_data: "{}"
    )

    batch_results = { sent: 1, failed: 0, skipped: 0, errors: [] }
    ResendBatchSender.any_instance.stubs(:send_batch!).returns(batch_results)

    post retry_failed_welcomes_admin_memberships_path, as: :json

    assert_response :success
    body = JSON.parse(response.body)
    assert_equal 1, body["sent"]
  end

  test "retry_failed_welcomes returns empty when no failures" do
    batch_results = { sent: 0, failed: 0, skipped: 0, errors: [] }
    ResendBatchSender.any_instance.stubs(:send_batch!).returns(batch_results)

    post retry_failed_welcomes_admin_memberships_path, as: :json

    assert_response :success
    body = JSON.parse(response.body)
    assert_equal 0, body["sent"]
  end

  # ============================================
  # Retry Stuck Sending
  # ============================================

  test "retry_stuck_sending resets and resends emails stuck for > 15 minutes" do
    stuck = UserEmail.create!(
      user: @user, email_type: "welcome", status: "sending",
      generated_subject: "Welcome", generated_body: "Hi",
      final_subject: "Welcome", final_body: "Hi",
      approved_at: 30.minutes.ago, updated_at: 20.minutes.ago
    )

    batch_results = { sent: 1, failed: 0, skipped: 0, errors: [] }
    ResendBatchSender.any_instance.stubs(:send_batch!).returns(batch_results)

    post retry_stuck_sending_admin_memberships_path, as: :json
    assert_response :success

    body = JSON.parse(response.body)
    assert_equal 1, body["sent"]
    assert_equal 0, body["already_delivered"]
  end

  test "retry_stuck_sending ignores recently-sending emails (< 15 min)" do
    recent = UserEmail.create!(
      user: @user, email_type: "welcome", status: "sending",
      generated_subject: "Welcome", generated_body: "Hi",
      final_subject: "Welcome", final_body: "Hi",
      approved_at: 5.minutes.ago, updated_at: 5.minutes.ago
    )

    post retry_stuck_sending_admin_memberships_path, as: :json
    assert_response :success

    body = JSON.parse(response.body)
    assert_equal 0, body["sent"]

    # Email should still be in "sending" status (not touched)
    assert_equal "sending", recent.reload.status
  end

  test "retry_stuck_sending marks already-delivered emails as sent" do
    stuck = UserEmail.create!(
      user: @user, email_type: "welcome", status: "sending",
      generated_subject: "Welcome", generated_body: "Hi",
      final_subject: "Welcome", final_body: "Hi",
      approved_at: 30.minutes.ago, updated_at: 20.minutes.ago,
      sent_message_id: "re_already_delivered_123"
    )

    # Simulate webhook already received — email was delivered even though job died
    EmailEvent.create!(
      resend_email_id: "re_already_delivered_123",
      event_type: "delivered",
      email_address: @user.email_address,
      user: @user,
      payload: {}
    )

    post retry_stuck_sending_admin_memberships_path, as: :json
    assert_response :success

    body = JSON.parse(response.body)
    assert_equal 0, body["sent"]           # no resend needed
    assert_equal 1, body["already_delivered"]  # detected via EmailEvent

    stuck.reload
    assert_equal "sent", stuck.status
    assert_not_nil stuck.sent_at
  end

  test "retry_stuck_sending is idempotent — second call finds nothing" do
    stuck = UserEmail.create!(
      user: @user, email_type: "welcome", status: "sending",
      generated_subject: "Welcome", generated_body: "Hi",
      final_subject: "Welcome", final_body: "Hi",
      approved_at: 30.minutes.ago, updated_at: 20.minutes.ago
    )

    batch_results = { sent: 1, failed: 0, skipped: 0, errors: [] }
    ResendBatchSender.any_instance.stubs(:send_batch!).returns(batch_results)

    # First call processes the stuck email
    post retry_stuck_sending_admin_memberships_path, as: :json
    assert_response :success
    first = JSON.parse(response.body)
    assert_equal 1, first["sent"]

    # Second call — email is now "approved" (reset by first call), not "sending"
    # So nothing matches the stuck query
    post retry_stuck_sending_admin_memberships_path, as: :json
    assert_response :success
    second = JSON.parse(response.body)
    assert_equal 0, second["sent"]
    assert_equal 0, second["already_delivered"]
  end

  # ============================================
  # Skip / Unskip
  # ============================================

  test "skip sets skipped_at" do
    assert_nil @membership.skipped_at

    post skip_admin_membership_path(@membership), as: :json
    assert_response :success

    @membership.reload
    assert_not_nil @membership.skipped_at
    assert_equal "skipped", JSON.parse(response.body)["status"]
  end

  test "unskip clears skipped_at" do
    @membership.update!(skipped_at: Time.current)

    post unskip_admin_membership_path(@membership), as: :json
    assert_response :success

    @membership.reload
    assert_nil @membership.skipped_at
    assert_equal "unskipped", JSON.parse(response.body)["status"]
  end

  # ============================================
  # Archive / Unarchive / Block
  # ============================================

  test "archive changes status to archived" do
    assert_difference "AdminAuditEvent.count", 1 do
      post archive_admin_membership_path(@membership), as: :json
    end
    assert_response :success
    assert_equal "archived", @membership.reload.status
    assert_not_nil @membership.last_activity_at
    assert_equal "archive_membership", AdminAuditEvent.last.action
  end

  test "archive requires admin auth" do
    sign_out
    post archive_admin_membership_path(@membership), as: :json
    assert_response :redirect
  end

  test "unarchive moves archived membership back to applied" do
    @membership.archive!
    assert_equal "archived", @membership.reload.status

    post unarchive_admin_membership_path(@membership), as: :json
    assert_response :success
    assert_equal "applied", @membership.reload.status
  end

  test "block changes status to blocked and cancels pending outreach" do
    outreach = UserEmail.create!(
      user: @user, email_type: "outreach", status: "generated",
      outreach_step: "step_1", generated_subject: "Hey", generated_body: "Test",
      generated_at: Time.current
    )

    post block_admin_membership_path(@membership), as: :json
    assert_response :success
    assert_equal "blocked", @membership.reload.status
    assert_equal "cancelled", outreach.reload.status
  end

  test "block requires admin auth" do
    sign_out
    post block_admin_membership_path(@membership), as: :json
    assert_response :redirect
  end

  test "block works from active status" do
    @membership.approve!
    @membership.update_column(:status, "active")

    post block_admin_membership_path(@membership), as: :json
    assert_response :success
    assert_equal "blocked", @membership.reload.status
    assert_equal "active", @membership.status_before_block
  end

  # ============================================
  # Save Welcome Edits (autosave)
  # ============================================

  test "save_welcome_edits persists edits and computes diff" do
    welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "generated",
      generated_subject: "Original Subject", generated_body: "Original body text",
      generated_at: Time.current
    )

    patch save_welcome_edits_admin_membership_path(@membership), as: :json, params: {
      welcome_email_id: welcome.id,
      final_subject: "Edited Subject",
      final_body: "Edited body text"
    }
    assert_response :success

    body = JSON.parse(response.body)
    assert_equal true, body["saved"]
    assert_equal true, body["edited"]

    welcome.reload
    assert_equal "Edited Subject", welcome.final_subject
    assert_equal "Edited body text", welcome.final_body
    assert_not_nil welcome.diff
  end

  # ============================================
  # Bounced email regression guard
  # ============================================

  test "send_queued_welcomes does NOT send bounced emails" do
    # Create a bounced welcome email
    bounced_welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "bounced",
      generated_subject: "Welcome", generated_body: "Hi",
      error_message: "Recipient address bounced"
    )

    # Create an approved welcome email for a different user
    other_user = User.create!(email_address: "other@example.com", password: "password123456")
    other_user.create_membership!(
      status: "applied",
      location: "LA",
      civic_issues: "Transit",
      civic_engagement: "Voted",
      why_join: "Help",
      grew_up: "a" * 140,
      civic_anger_story: "a" * 140,
      most_broken: "a" * 140,
      influential_leader: "a" * 140,
      applied_at: Time.current
    )
    approved_welcome = UserEmail.create!(
      user: other_user, email_type: "welcome", status: "approved",
      generated_subject: "Welcome", generated_body: "Hi Other",
      final_subject: "Welcome", final_body: "Hi Other",
      approved_at: Time.current
    )

    batch_results = { sent: 1, failed: 0, skipped: 0, errors: [] }
    ResendBatchSender.any_instance.stubs(:send_batch!).returns(batch_results)

    post send_queued_welcomes_admin_memberships_path, as: :json
    assert_response :success

    # Bounced email should NOT have been included (still bounced)
    bounced_welcome.reload
    assert_equal "bounced", bounced_welcome.status
  end

  # ============================================
  # Review serializer includes skipped_at and address bounces
  # ============================================

  test "review_detail JSON includes skipped_at" do
    @membership.update!(skipped_at: Time.current)

    get review_detail_admin_membership_path(@membership, format: :json)
    assert_response :success

    entry = JSON.parse(response.body)
    assert_not_nil entry["skipped_at"]
  end

  test "review_detail JSON includes address-level bounce events" do
    welcome = UserEmail.create!(
      user: @user, email_type: "welcome", status: "generated",
      generated_subject: "Welcome", generated_body: "Hi",
      generated_at: Time.current
    )

    # Create a bounce event for the user's email address (from a previous email, not this welcome)
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "bounced",
      resend_email_id: "re_old_email_123",
      payload: {}
    )

    get review_detail_admin_membership_path(@membership, format: :json)
    assert_response :success

    entry = JSON.parse(response.body)
    events = entry.dig("welcome_email", "delivery_events")
    assert events.any? { |e| e["event_type"] == "bounced" }
  end

  test "non-admin user cannot access admin memberships" do
    sign_in_as(@user)

    get admin_memberships_path
    assert_redirected_to root_path
  end

  # ============================================
  # Outreach actions
  # ============================================

  test "generate_outreach queues job and returns generating" do
    assert_enqueued_with(job: OutreachEmailGenerationJob) do
      post generate_outreach_admin_membership_path(@membership), params: { step: "step_1" }, as: :json
    end
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "generating", json["status"]
    assert_equal "step_1", json["step"]
  end

  test "generate_outreach requires step param" do
    post generate_outreach_admin_membership_path(@membership), params: {}, as: :json
    assert_response :unprocessable_entity
  end

  test "generate_outreach auto-repairs invalid conversation_id from sent email" do
    # Create a sent outreach email with a valid conversation_id
    sent_email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_subject: "Hey", generated_body: "Hello",
      generated_at: 1.hour.ago, sent_at: 30.minutes.ago
    )
    # Set membership to an invalid conversation_id (no UserEmail with this id exists)
    invalid_id = sent_email.id + 99999
    @membership.update_column(:outreach_conversation_id, invalid_id)

    assert_enqueued_with(job: OutreachEmailGenerationJob) do
      post generate_outreach_admin_membership_path(@membership), params: { step: "step_2" }, as: :json
    end
    assert_response :success

    # Membership should be auto-repaired to the sent email's conversation_id
    @membership.reload
    assert_equal sent_email.conversation_id, @membership.outreach_conversation_id

    # The new generating email should use the corrected conversation_id
    generating = @user.user_emails.where(email_type: "outreach", outreach_step: "step_2", status: "generating").last
    assert_not_nil generating
    assert_equal sent_email.conversation_id, generating.conversation_id
  end

  test "generate_outreach uses self-id when invalid and no sent emails exist" do
    # Set membership to an invalid conversation_id with no sent outreach emails
    @membership.update_column(:outreach_conversation_id, 999999)

    assert_enqueued_with(job: OutreachEmailGenerationJob) do
      post generate_outreach_admin_membership_path(@membership), params: { step: "step_1" }, as: :json
    end
    assert_response :success

    # conv_id is nil, so UserEmail after_create callback sets conversation_id to its own id
    generating = @user.user_emails.where(email_type: "outreach", outreach_step: "step_1", status: "generating").last
    assert_not_nil generating
    assert_equal generating.id, generating.conversation_id
  end

  test "generate_outreach falls back to self-id when sent email is deleted after membership setup" do
    # Membership has invalid conversation_id AND no sent outreach emails exist
    # (sent email was deleted — simulates double-corrupt where repair source is gone)
    @membership.update_column(:outreach_conversation_id, 999999)

    # Create and immediately destroy a sent email so the query finds nothing
    sent = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_subject: "Hey", generated_body: "Hello",
      generated_at: 1.hour.ago, sent_at: 30.minutes.ago)
    sent.destroy!

    assert_enqueued_with(job: OutreachEmailGenerationJob) do
      post generate_outreach_admin_membership_path(@membership), params: { step: "step_2" }, as: :json
    end
    assert_response :success

    generating = @user.user_emails.where(email_type: "outreach", outreach_step: "step_2", status: "generating").last
    assert_not_nil generating
    assert_equal generating.id, generating.conversation_id
  end

  test "send_outreach sends generated email and resolves {{signoff}} with sender name" do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)
    email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "generated", generated_subject: "Hey", generated_body: "What issues matter?\n{{signoff}}",
      generated_at: Time.current
    )

    assert_enqueued_with(job: OutreachMailJob) do
      post send_outreach_admin_membership_path(@membership), params: { outreach_email_id: email.id }, as: :json
    end
    assert_response :success
    email.reload
    assert_equal "approved", email.status
    assert_equal @admin.id, email.sent_by_id
    # {{signoff}} resolved to admin's full name + Garryslist.org at send time.
    # admin_user fixture has name "Admin User" — unified format: -<full name>\nGarryslist.org.
    assert_equal "What issues matter?\n-Admin User\nGarryslist.org", email.final_body
    @membership.reload
    assert_equal "step_1", @membership.outreach_step
  end

  test "send_outreach rejects non-generated email" do
    email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_subject: "Hey", generated_body: "Body"
    )
    post send_outreach_admin_membership_path(@membership), params: { outreach_email_id: email.id }, as: :json
    assert_response :unprocessable_entity
  end

  test "decide accept approves membership" do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)
    @user.applicant_screening&.destroy
    @user.reload
    @user.create_applicant_screening!(
      screening_status: "completed", affinity_score: 70,
      affinity_reasoning: "Good", admin_summary: "Good."
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "", tool_use: [{ name: "write_outreach_email", input: { subject: "Welcome", body: "You're in!\n\n-Garry" } }],
      usage: { input_tokens: 500, output_tokens: 50 }
    })

    post decide_admin_membership_path(@membership), params: { decision: "accept", with_email: true }, as: :json
    assert_response :success
    @membership.reload
    assert @membership.approved?
  end

  test "decide reject rejects membership" do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)
    @user.applicant_screening&.destroy
    @user.reload
    @user.create_applicant_screening!(
      screening_status: "completed", affinity_score: 70,
      affinity_reasoning: "Good", admin_summary: "Good."
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "", tool_use: [{ name: "write_outreach_email", input: { body: "Not a fit.\n\n-Garry" } }],
      usage: { input_tokens: 500, output_tokens: 30 }
    })

    post decide_admin_membership_path(@membership), params: { decision: "reject", with_email: true }, as: :json
    assert_response :success
    @membership.reload
    assert @membership.rejected?
  end

  test "decide with invalid decision returns error" do
    post decide_admin_membership_path(@membership), params: { decision: "maybe" }, as: :json
    assert_response :unprocessable_entity
  end

  test "batch_generate_outreach queues jobs for v2 memberships without outreach" do
    @membership.update!(membership_version: Membership::VERSION_CONVERSATIONAL)

    assert_enqueued_with(job: OutreachEmailGenerationJob, args: [@user.id, { step: "step_1" }]) do
      post batch_generate_outreach_admin_memberships_path, as: :json
    end
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 1, json["queued"]
  end

  test "batch_generate_outreach skips v1 memberships" do
    @membership.update!(membership_version: Membership::VERSION_WELCOME_EMAIL)

    assert_enqueued_jobs 0, only: OutreachEmailGenerationJob do
      post batch_generate_outreach_admin_memberships_path, as: :json
    end
    json = JSON.parse(response.body)
    assert_equal 0, json["queued"]
  end

  test "batch_generate_outreach regenerates failed step_1 emails" do
    @membership.update!(membership_version: Membership::VERSION_CONVERSATIONAL)
    failed_email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "failed", error_message: "LLM generation timed out"
    )

    assert_enqueued_with(job: OutreachEmailGenerationJob, args: [@user.id, { step: "step_1" }]) do
      post batch_generate_outreach_admin_memberships_path, as: :json
    end
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 1, json["queued"]
    assert_not UserEmail.exists?(failed_email.id), "Failed email should be destroyed before regeneration"
  end

  test "batch_generate_outreach skips v2 memberships with generated step_1 email" do
    @membership.update!(membership_version: Membership::VERSION_CONVERSATIONAL)
    UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "generated", generated_subject: "Hello", generated_body: "Welcome"
    )

    assert_enqueued_jobs 0, only: OutreachEmailGenerationJob do
      post batch_generate_outreach_admin_memberships_path, as: :json
    end
    json = JSON.parse(response.body)
    assert_equal 0, json["queued"]
  end

  test "batch_generate_welcome skips outreach users" do
    # Set up an outreach conversation on this membership
    @membership.update!(outreach_conversation_id: 999)

    post batch_generate_welcome_admin_memberships_path, as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 0, json["queued"]
  end

  test "review_detail includes outreach data" do
    @membership.update!(outreach_step: "step_1", outreach_conversation_id: nil)
    get review_detail_admin_membership_path(@membership), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "step_1", json.dig("outreach", "step")
  end

  # ============================================
  # queue_outreach
  # ============================================

  test "queue_outreach marks generated email as approved and resolves {{signoff}} with sending admin's full name" do
    email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "generated", generated_subject: "Hey", generated_body: "What issues matter? {{signoff}}",
      generated_at: Time.current
    )

    assert_no_enqueued_jobs(only: OutreachMailJob) do
      post queue_outreach_admin_membership_path(@membership), params: { outreach_email_id: email.id }, as: :json
    end
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "approved", json["status"]

    email.reload
    assert_equal "approved", email.status
    assert_not_nil email.approved_at
    assert_equal "Hey", email.final_subject
    # {{signoff}} resolved: admin_user ("Admin User", not Garry) → full name + Garryslist.org.
    assert_equal "What issues matter? -Admin User\nGarryslist.org", email.final_body
    assert_equal @admin.id, email.sent_by_id

    @membership.reload
    assert_equal "step_1", @membership.outreach_step
  end

  test "queue_outreach resolves {{signoff}} to just -Garry when sender is Garry" do
    garry_email = "garry-test-#{SecureRandom.hex(4)}@garryslist.org"
    garry = User.create!(
      name: "Garry Tan", email_address: garry_email, canonical_email: garry_email,
      password_digest: BCrypt::Password.create("password"), admin: true, accepted_tos_at: Time.current
    )
    sign_in_as(garry)

    email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "generated", generated_subject: "Hey", generated_body: "What issues matter? {{signoff}}",
      generated_at: Time.current
    )

    post queue_outreach_admin_membership_path(@membership), params: { outreach_email_id: email.id }, as: :json
    assert_response :success

    email.reload
    # Garry's sign-off stays terse: just "-Garry", no org line.
    assert_equal "What issues matter? -Garry", email.final_body
    assert_equal garry.id, email.sent_by_id
  end

  test "queue_outreach rejects non-generated email" do
    email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_subject: "Hey", generated_body: "Body"
    )
    post queue_outreach_admin_membership_path(@membership), params: { outreach_email_id: email.id }, as: :json
    assert_response :unprocessable_entity
  end

  test "queue_outreach saves edits when provided" do
    email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "generated", generated_subject: "Hey", generated_body: "Original body",
      generated_at: Time.current
    )

    post queue_outreach_admin_membership_path(@membership), params: {
      outreach_email_id: email.id,
      final_subject: "Edited subject",
      final_body: "Edited body"
    }, as: :json
    assert_response :success

    email.reload
    assert_equal "Edited subject", email.final_subject
    assert_equal "Edited body", email.final_body
  end

  # ============================================
  # send_queued_outreach
  # ============================================

  test "send_queued_outreach batch sends approved outreach emails" do
    email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "approved", approved_at: Time.current,
      generated_subject: "Hey", generated_body: "Body",
      final_subject: "Hey", final_body: "Body"
    )

    Resend::Emails.stubs(:send).returns({ "id" => "re_123" })

    post send_queued_outreach_admin_memberships_path, as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 1, json["sent"]
  end

  test "send_queued_outreach returns zero when no approved outreach" do
    post send_queued_outreach_admin_memberships_path, as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 0, json["sent"]
  end

  test "review_detail includes approved_at in outreach drafts" do
    @membership.update!(outreach_step: "step_1", outreach_conversation_id: nil)
    email = UserEmail.create!(
      user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "approved", approved_at: 1.hour.ago,
      generated_subject: "Hey", generated_body: "Body",
      final_subject: "Hey", final_body: "Body"
    )

    get review_detail_admin_membership_path(@membership), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    draft = json.dig("outreach", "drafts")&.find { |d| d["id"] == email.id }
    assert_not_nil draft
    assert_not_nil draft["approved_at"]
  end

  # ─── delete_outreach (T4-T8) ───────────────────────────────────

  test "delete_outreach cancels generating email (T4)" do
    email = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1", status: "generating")
    delete delete_outreach_admin_membership_path(@membership), params: { outreach_email_id: email.id }, as: :json
    assert_response :success
    assert_equal "cancelled", email.reload.status
  end

  test "delete_outreach cancels generated email (T5)" do
    email = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1", status: "generated",
      generated_subject: "Hey", generated_body: "Hi")
    delete delete_outreach_admin_membership_path(@membership), params: { outreach_email_id: email.id }, as: :json
    assert_response :success
    assert_equal "cancelled", email.reload.status
  end

  test "delete_outreach cancels approved email (T6)" do
    email = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1", status: "approved",
      generated_subject: "Hey", generated_body: "Hi", approved_at: Time.current)
    delete delete_outreach_admin_membership_path(@membership), params: { outreach_email_id: email.id }, as: :json
    assert_response :success
    assert_equal "cancelled", email.reload.status
  end

  test "delete_outreach rejects sent email (T7)" do
    email = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1", status: "sent",
      generated_subject: "Hey", generated_body: "Hi", sent_at: Time.current)
    delete delete_outreach_admin_membership_path(@membership), params: { outreach_email_id: email.id }, as: :json
    assert_response :unprocessable_entity
    assert_equal "sent", email.reload.status
  end

  test "delete_outreach rejects sending email (T8)" do
    email = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1", status: "sending",
      generated_subject: "Hey", generated_body: "Hi")
    delete delete_outreach_admin_membership_path(@membership), params: { outreach_email_id: email.id }, as: :json
    assert_response :unprocessable_entity
    assert_equal "sending", email.reload.status
  end

  # ─── review JSON exchange_count (T12) ──────────────────────────

  test "review JSON includes exchange_count for v2 members (T12)" do
    @membership.update!(membership_version: Membership::VERSION_CONVERSATIONAL)
    # Create outreach conversation
    email = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1", status: "sent",
      generated_subject: "Hey", generated_body: "Hi", sent_at: Time.current)
    @membership.update!(outreach_conversation_id: email.conversation_id)
    # Create a reply
    UserReply.create!(user: @user, user_email: email, conversation_id: email.conversation_id,
      raw_body: "Thanks!", extracted_body: "Thanks!", from_email: @user.email_address,
      message_id: "<test-#{SecureRandom.hex(4)}@example.com>", processing_status: "processed",
      received_at: Time.current)

    get review_admin_memberships_path, as: :json
    assert_response :success
    json = JSON.parse(response.body)
    item = json["items"].find { |i| i["id"] == @membership.id }
    assert_not_nil item
    assert_equal 2, item["exchange_count"]  # 1 sent email + 1 reply
  end

  test "cancelled emails are filtered from review_detail drafts" do
    email = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1", status: "cancelled")
    get review_detail_admin_membership_path(@membership), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    draft_ids = json.dig("outreach", "drafts")&.map { |d| d["id"] } || []
    assert_not_includes draft_ids, email.id
  end
end
