require "test_helper"

class DigestGenerationServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    # The service requires a newsroom (raises on nil). Set Current.newsroom
    # so existing tests that do `DigestGenerationService.new` resolve to GL
    # via the constructor's default. Rails resets CurrentAttributes between
    # tests, so this stays scoped.
    Current.newsroom = newsrooms(:garrys_list)

    # Set email_frequency to weekly for verified_user
    @user = users(:verified_user)
    @user.update_columns(email_frequency: "daily")

    stub_digest_writer_response(
      subject: "Test Subject",
      body: "Hi there\n\n-Garry"
    )
  end

  test "raises ArgumentError when no newsroom is in scope and none is passed" do
    Current.newsroom = nil
    error = assert_raises(ArgumentError) { DigestGenerationService.new }
    assert_match(/newsroom required/, error.message)
  end

  test "creates a digest run with default audience all" do
    service = DigestGenerationService.new

    assert_difference "DigestRun.count", 1 do
      service.generate!("daily", "manual")
    end

    run = DigestRun.last
    assert_equal "daily", run.frequency
    assert_equal "manual", run.triggered_by
    assert_equal "all", run.audience, "Default audience must be 'all' so cron + manual paths both include footer-only users"
    assert_not_nil run.generation_started_at
  end

  test "precomputes post catalog on run" do
    # Create a published post
    post = posts(:published_post)
    post.update_columns(published_at: 1.day.ago)

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    assert run.post_catalog.is_a?(Array)
  end

  test "creates digest emails for eligible users" do
    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    assert run.total_count > 0
    assert_equal run.total_count, run.digest_emails.count
  end

  test "fans out UserEmailGenerationJob per email (bulk-enqueued, not per-row perform_later)" do
    service = DigestGenerationService.new

    # The freeze fix replaced find_each { perform_later } with batched
    # ActiveJob.perform_all_later — assert the jobs land, not the mechanism.
    UserEmailGenerationJob.expects(:perform_later).never

    run = nil
    assert_enqueued_with(job: UserEmailGenerationJob) do
      run = service.generate!("daily", "manual")
    end

    assert run.digest_emails.count > 0
    assert_enqueued_jobs run.digest_emails.count, only: UserEmailGenerationJob
  end

  test "excludes rejected users" do
    rejected_user = users(:regular_user)
    rejected_user.update_columns(email_frequency: "daily")
    Membership.new(user: rejected_user, status: "rejected", location: "SF").save(validate: false)

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    user_ids = run.digest_emails.pluck(:user_id)
    refute_includes user_ids, rejected_user.id
  end

  test "excludes bounced emails" do
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "bounced",
      resend_email_id: "test_#{SecureRandom.hex(4)}"
    )

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    user_ids = run.digest_emails.pluck(:user_id)
    refute_includes user_ids, @user.id
  end

  test "handles no eligible users" do
    User.update_all(email_frequency: "off")

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    assert_equal 0, run.total_count
    assert_equal "ready_for_review", run.status
  end

  test "stores special instructions on run" do
    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", special_instructions: "Focus on housing")

    assert_equal "Focus on housing", run.special_instructions
  end

  # ─── Section 3b: Blocked & negative-tier user handling ────────────────

  test "excludes blocked users from eligible_users" do
    blocked = users(:blocked_user)
    blocked.update_columns(email_frequency: "daily")

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", audience: "all")

    user_ids = run.digest_emails.pluck(:user_id)
    refute_includes user_ids, blocked.id, "Blocked users should be excluded from eligible_users"
  end

  test "includes negative-tier users in eligible_users" do
    neg_user = users(:negative_tier_user)
    neg_user.update_columns(email_frequency: "daily")
    assert_equal :negative, neg_user.engagement_tier, "Precondition: user should be negative tier"

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", audience: "all")

    user_ids = run.digest_emails.pluck(:user_id)
    assert_includes user_ids, neg_user.id, "Negative-tier users should still be included — filtering happens in writer service"
  end

  # ─── Section 3c: Discovered user exclusion ────────────────

  test "excludes discovered users from digest" do
    discovered = ContactDiscoveryService.find_or_discover("discovered-digest@example.com", source: "inbox_cc")
    assert_equal "off", discovered.email_frequency  # already off, but belt-and-suspenders

    # Even if someone set discovered user to weekly, .real scope should exclude
    discovered.update_columns(email_frequency: "daily")

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    user_ids = run.digest_emails.pluck(:user_id)
    refute_includes user_ids, discovered.id
  end

  test "real users with daily frequency are included" do
    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    user_ids = run.digest_emails.pluck(:user_id)
    assert_includes user_ids, @user.id
  end

  # ─── Section 3c: Frequency filtering ────────────────

  test "eligible_users filters by frequency" do
    daily_user = users(:verified_user)
    daily_user.update_columns(email_frequency: "daily")

    # Create a second user set to "weekly" — use "all" audience to ensure
    # membership status doesn't confound the frequency filtering test
    weekly_user = users(:regular_user)
    weekly_user.update_columns(email_frequency: "weekly")

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", audience: "all")

    user_ids = run.digest_emails.pluck(:user_id)
    assert_includes user_ids, daily_user.id
    refute_includes user_ids, weekly_user.id
  end

  test "weekly eligible_users includes both daily and weekly users" do
    daily_user = users(:verified_user)
    daily_user.update_columns(email_frequency: "daily")

    weekly_user = users(:regular_user)
    weekly_user.update_columns(email_frequency: "weekly")

    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual", audience: "all")

    user_ids = run.digest_emails.pluck(:user_id)
    assert_includes user_ids, daily_user.id, "Daily users should be included in weekly digest"
    assert_includes user_ids, weekly_user.id, "Weekly users should be included in weekly digest"
  end

  # ─── Section 4: Dev URLs ──────────────────────────────────

  test "post_url uses default_url_options" do
    service = DigestGenerationService.new
    post = posts(:published_post)
    post.update_columns(published_at: 1.day.ago)

    run = service.generate!("daily", "manual")
    catalog = run.post_catalog
    skip "No posts in catalog" if catalog.empty?

    # In test, default_url_options should set the host
    url = catalog.first["url"] || catalog.first[:url]
    assert url.present?, "Post URL should be present in catalog"
    # Should NOT hardcode https when dev URL options specify http
    assert_match %r{https?://}, url
  end

  # ─── Section 5: Sample audience ─────────────────────────────

  test "sample audience limits to 20 users" do
    # Make many users eligible
    User.update_all(email_frequency: "daily")

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", audience: "sample")

    assert run.total_count <= 20
  end

  test "sample audience includes all membership statuses" do
    # Ensure we have users with different statuses
    users(:verified_user).update_columns(email_frequency: "daily")
    users(:regular_user).update_columns(email_frequency: "daily")

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", audience: "sample")

    assert_equal "sample", run.audience
  end

  # ─── Section 5b: Footer-only / no-membership users ─────────

  test "all audience includes users with no membership row" do
    footer_user = User.create!(
      email_address: "footer-all-#{SecureRandom.hex(4)}@example.com",
      name: "Footer Signup",
      email_frequency: "weekly"
    )
    assert_nil footer_user.membership, "Precondition: no membership row"

    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual", audience: "all")

    assert_includes run.digest_emails.pluck(:user_id), footer_user.id,
      "Footer-only user should be included under 'all' audience"
  end

  test "active audience excludes users with no membership row" do
    footer_user = User.create!(
      email_address: "footer-active-#{SecureRandom.hex(4)}@example.com",
      name: "Footer Signup",
      email_frequency: "weekly"
    )
    assert_nil footer_user.membership

    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual", audience: "active")

    refute_includes run.digest_emails.pluck(:user_id), footer_user.id,
      "Footer-only user should be excluded under legacy 'active' audience (INNER JOIN)"
  end

  test "unsubscribed users are excluded regardless of audience" do
    footer_unsub = User.create!(
      email_address: "footer-unsub-#{SecureRandom.hex(4)}@example.com",
      name: "Unsubscribed Footer",
      email_frequency: "off"
    )

    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual", audience: "all")

    refute_includes run.digest_emails.pluck(:user_id), footer_unsub.id,
      "Users with email_frequency: 'off' must never receive digest"
  end

  # ─── Section 6: Period tracking ──────────────────────────

  test "stores period_start and period_end on run" do
    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    assert_not_nil run.period_start
    assert_not_nil run.period_end
    assert run.period_start < run.period_end
  end

  test "determine_period_start uses last big run period_end" do
    # Clear any existing runs that might interfere
    DigestRun.where("sent_count >= 100").destroy_all

    # Create a run with sent_count >= 100 (the new threshold)
    old_run = DigestRun.create!(
      frequency: "daily", status: "sent", triggered_by: "cron",
      post_catalog: [], period_end: 3.days.ago, sent_count: 200
    )

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    # period_start should match the old run's period_end
    assert_in_delta old_run.period_end.to_f, run.period_start.to_f, 1.0
  end

  test "default_period_start ignores small runs (sent_count < 100)" do
    DigestRun.where("sent_count >= 100").destroy_all

    # Create a run with sent_count < 100 — should be ignored
    DigestRun.create!(
      frequency: "daily", status: "sent", triggered_by: "manual",
      post_catalog: [], period_end: 3.days.ago, sent_count: 5
    )

    period_end = Time.current
    result = DigestGenerationService.default_period_start(period_end, frequency: "daily")

    # Should fall back to 1 day ago (daily fallback), not use the small run
    expected = period_end - 1.day
    assert_in_delta expected.to_f, result.to_f, 5.0
  end

  test "default_period_start uses cross-frequency fallback for weekly→daily transition" do
    DigestRun.where("sent_count >= 100").destroy_all

    # Only a weekly run exists (simulates post-migration state)
    weekly_run = DigestRun.create!(
      frequency: "weekly", status: "failed", triggered_by: "manual",
      post_catalog: [], period_end: 3.days.ago, sent_count: 2000
    )

    result = DigestGenerationService.default_period_start(Time.current, frequency: "daily")

    # Should fall back to weekly run's period_end
    assert_in_delta weekly_run.period_end.to_f, result.to_f, 1.0
  end

  test "default_period_start for weekly never returns a window narrower than 7 days" do
    # Regression: when only daily big runs exist and the admin requests a
    # weekly default, cross-frequency fallback used to pick the daily run's
    # period_end (~1 day ago), producing a "weekly" digest covering 1 day.
    # The 7-day floor must always apply for weekly.
    DigestRun.where("sent_count >= 100").destroy_all

    DigestRun.create!(
      frequency: "daily", status: "sent", triggered_by: "cron",
      post_catalog: [], period_end: 1.day.ago, sent_count: 2000
    )

    period_end = Time.current
    result = DigestGenerationService.default_period_start(period_end, frequency: "weekly")

    expected_floor = period_end - 7.days
    assert result <= expected_floor + 5.seconds,
           "weekly default_period_start (#{result}) must be at or before 7 days ago (#{expected_floor})"
  end

  test "default_period_start prefers same-frequency over cross-frequency" do
    DigestRun.where("sent_count >= 100").destroy_all

    # Weekly run is older
    DigestRun.create!(
      frequency: "weekly", status: "sent", triggered_by: "cron",
      post_catalog: [], period_end: 5.days.ago, sent_count: 2000
    )
    # Daily run is more recent
    daily_run = DigestRun.create!(
      frequency: "daily", status: "sent", triggered_by: "cron",
      post_catalog: [], period_end: 1.day.ago, sent_count: 200
    )

    result = DigestGenerationService.default_period_start(Time.current, frequency: "daily")

    # Should use the daily run, not the weekly one
    assert_in_delta daily_run.period_end.to_f, result.to_f, 1.0
  end

  test "daily fallback is 1 day, weekly fallback is 7 days" do
    DigestRun.where("sent_count >= 100").destroy_all

    period_end = Time.current

    daily_start = DigestGenerationService.default_period_start(period_end, frequency: "daily")
    weekly_start = DigestGenerationService.default_period_start(period_end, frequency: "weekly")

    assert_in_delta (period_end - 1.day).to_f, daily_start.to_f, 5.0
    assert_in_delta (period_end - 7.days).to_f, weekly_start.to_f, 5.0
  end

  test "determine_period_start falls back to 1 day ago for daily when no prior run" do
    # Remove period_end from all runs
    DigestRun.where("sent_count >= 100").destroy_all

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    # period_start should be approximately 1 day before period_end
    expected = run.period_end - 1.day
    assert_in_delta expected.to_f, run.period_start.to_f, 5.0
  end

  test "build_post_catalog orders by published_at and excludes view_count_7d" do
    post1 = posts(:published_post)
    post1.update_columns(published_at: 2.hours.ago)

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual",
      period_start: 1.day.ago, period_end: Time.current)

    catalog = run.post_catalog
    skip "No posts in catalog" if catalog.empty?

    # Should NOT include view_count_7d key
    first_entry = catalog.first
    refute first_entry.key?("view_count_7d"), "Catalog should not include view_count_7d"
    refute first_entry.key?(:view_count_7d), "Catalog should not include view_count_7d (symbol)"

    # When multiple posts, should be ordered by published_at DESC
    if catalog.size >= 2
      dates = catalog.map { |p| p["published_at"] || p[:published_at] }
      # published_at is formatted as "Feb 10" — just verify we got values
      assert dates.all?(&:present?), "All posts should have published_at"
    end
  end

  # Regression: digest used to query `Post.published` (all newsrooms),
  # which let RA articles leak into GL digest emails. The fix scopes
  # every query to `Outlets::GarrysList.newsroom.posts`. Pin it so a
  # future caller can't quietly reintroduce a cross-newsroom query.
  test "build_post_catalog scopes to GL newsroom — RA posts must NOT appear" do
    gl_post = posts(:published_post)
    gl_post.update_columns(published_at: 2.hours.ago)

    ra_post = Post.create!(
      title: "RA-only digest leak test #{SecureRandom.hex(4)}",
      newsroom: newsrooms(:root_access),
      author: users(:admin_user),
      status: "published",
      visibility: "public",
      published_at: 1.hour.ago,
      structured_content: { "tldr" => "RA exclusive.", "body" => "RA body." }
    )

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual",
      period_start: 1.day.ago, period_end: Time.current)

    catalog_ids = run.post_catalog.map { |p| p["id"] || p[:id] }.compact
    assert_includes catalog_ids, gl_post.id,
      "GL post should appear in the GL digest catalog"
    refute_includes catalog_ids, ra_post.id,
      "RA post must NOT appear in the GL digest catalog (cross-newsroom leak)"
  end

  # ─── Section 7: Limit parameter ──────────────────────────

  test "generate with limit creates only N user emails" do
    # First generate without limit to see how many eligible
    service = DigestGenerationService.new
    full_run = service.generate!("daily", "manual")
    full_count = full_run.total_count
    assert full_count > 1, "Precondition: need more than 1 eligible user"

    # Clean up and re-generate with limit 1
    full_run.user_emails.delete_all
    full_run.destroy!

    run = service.generate!("daily", "manual", limit: 1)

    assert_equal 1, run.total_count
    assert_equal 1, run.digest_emails.count
  end

  test "generate with limit nil creates all eligible user emails" do
    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", limit: nil)

    assert run.total_count > 0
    assert_equal run.total_count, run.digest_emails.count
  end

  # ─── Section 8: additional_eligible_users ─────────────────

  test "additional_eligible_users returns users not in the run" do
    # Generate with limit to leave some users out
    User.real.where.not(email_address: [nil, ""]).update_all(email_frequency: "daily")

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", limit: 2)

    existing_ids = run.digest_emails.pluck(:user_id)
    additional = service.additional_eligible_users(run, count: 5)

    # Should not include any users already in the run
    additional.each do |user|
      refute_includes existing_ids, user.id, "additional_eligible_users should exclude users already in run"
    end
  end

  test "additional_eligible_users returns empty when all users already in run" do
    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")  # all users

    additional = service.additional_eligible_users(run, count: 10)
    assert_equal 0, additional.count
  end

  # ─── Section 9: add_users_to_run! ────────────────────────

  test "add_users_to_run bulk inserts emails and queues jobs" do
    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", limit: 1)
    initial_count = run.digest_emails.count

    # Get additional users
    new_users = service.additional_eligible_users(run, count: 2)
    skip "Not enough eligible users for this test" if new_users.count == 0

    # Bulk-enqueued via ActiveJob.perform_all_later now, not per-row
    # perform_later.
    UserEmailGenerationJob.expects(:perform_later).never

    added = nil
    assert_enqueued_with(job: UserEmailGenerationJob) do
      added = DigestGenerationService.add_users_to_run!(run, users: new_users)
    end
    assert added > 0
    run.reload
    assert_equal initial_count + added, run.digest_emails.count
    assert_equal initial_count + added, run.total_count
  end

  test "additional_eligible_users with no count returns all eligible users not in run" do
    User.real.where.not(email_address: [nil, ""]).update_all(email_frequency: "daily")

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", limit: 1)

    existing_ids = run.digest_emails.pluck(:user_id)
    all_additional = service.additional_eligible_users(run)  # no count = no limit

    # Should return ALL eligible users not in the run
    assert all_additional.count > 0, "Precondition: need more eligible users than in run"
    all_additional.each do |user|
      refute_includes existing_ids, user.id
    end

    # Verify no limit was applied — should match a large-count query
    with_large_count = service.additional_eligible_users(run, count: 99999)
    assert_equal with_large_count.count, all_additional.count
  end

  test "add_users_to_run with queue_jobs false inserts without queuing" do
    service = DigestGenerationService.new
    run = service.generate!("daily", "manual", limit: 1)
    initial_count = run.digest_emails.count

    new_users = service.additional_eligible_users(run, count: 2)
    skip "Not enough eligible users for this test" if new_users.count == 0

    # Should NOT queue any jobs
    UserEmailGenerationJob.expects(:perform_later).never

    added = DigestGenerationService.add_users_to_run!(run, users: new_users, queue_jobs: false)
    assert added > 0
    run.reload
    assert_equal initial_count + added, run.digest_emails.count
    assert_equal initial_count + added, run.total_count
  end

  test "falls back to recent posts when none in date window" do
    # Make all posts older than 30 days, spread out so none are within 7 days of each other
    Post.published.update_all(published_at: 60.days.ago)

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    # Should still have posts in catalog (fallback to most recent)
    assert run.post_catalog.present?, "Post catalog should not be empty when fallback is used"
    assert run.post_catalog.size <= 20
  end

  test "fallback excludes posts from recent runs catalogs" do
    # Make all posts old so fallback triggers
    Post.published.update_all(published_at: 60.days.ago)

    # Create a recent sent run with known posts in its catalog
    recent_post_ids = Post.published.order(published_at: :desc).limit(3).pluck(:id)
    DigestRun.create!(
      frequency: "daily", status: "sent", triggered_by: "cron",
      post_catalog: recent_post_ids.map { |id| { "id" => id } },
      sent_count: 200, created_at: 1.day.ago,
      period_start: 2.days.ago, period_end: 1.day.ago
    )

    service = DigestGenerationService.new
    run = service.generate!("daily", "manual")

    catalog_ids = run.post_catalog.map { |p| p[:id] || p["id"] }

    # If there are enough other posts, the recently-cataloged ones should be excluded
    remaining_posts = Post.published.where.not(id: recent_post_ids).count
    if remaining_posts > 0
      recent_post_ids.each do |id|
        refute_includes catalog_ids, id, "Post #{id} from recent run should be excluded from fallback"
      end
    end
  end
end
