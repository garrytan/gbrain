require "test_helper"

class DigestContextBuilderTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @post_catalog = [
      {
        id: 1,
        title: "Test Post",
        tldr: "A test post",
        url: "https://garryslist.org/posts/test",
        channels: ["Housing & YIMBY"],
        view_count_7d: 100,
        published_at: "Feb 10"
      },
      {
        id: 2,
        title: "Safety Post",
        tldr: "About safety",
        url: "https://garryslist.org/posts/safety",
        channels: ["Public Safety & Policing"],
        view_count_7d: 50,
        published_at: "Feb 11"
      }
    ]
  end

  test "builds user context with basic info" do
    result = DigestContextBuilder.build(@user, @post_catalog)

    assert_not_nil result
    ctx = result[:user_context]

    assert_equal @user.first_name, ctx[:first_name]
    assert_equal @user.name, ctx[:full_name]
    assert_equal @user.email_address, ctx[:email]
    assert_equal "active", ctx[:membership_status]
    assert_includes ctx[:membership_status_context], "Active member"
  end

  test "includes political profile when present" do
    profile = @user.ensure_political_profile
    profile.update!(
      political_origin_story: "Got into politics after a housing fight",
      political_goals: "More housing for everyone",
      issue_positions: [{ "issue" => "housing", "stance" => "support" }],
      admired_politicians: [{ "name" => "Scott Wiener" }]
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    ctx = result[:user_context]

    assert_equal "Got into politics after a housing fight", ctx[:political_origin_story]
    assert_equal "More housing for everyone", ctx[:political_goals]
    assert_equal 1, ctx[:issue_positions].size
    assert_equal 1, ctx[:admired_politicians].size
  end

  test "includes memories" do
    @user.memories.create!(
      memory_type: "fact",
      category: "personal",
      content: "Lives in the Sunset district",
      confidence: 80
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    ctx = result[:user_context]

    assert ctx[:memories].any? { |m| m.include?("Lives in the Sunset district") }
  end

  test "includes essays from membership" do
    @user.membership.update_columns(
      why_join: "I care about housing",
      civic_issues: "Housing affordability"
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    ctx = result[:user_context]

    assert_equal "I care about housing", ctx[:essays][:why_join]
    assert_equal "Housing affordability", ctx[:essays][:civic_issues]
  end

  test "includes channel preferences" do
    UserChannelPreference.upsert_preference(
      user: @user,
      channel: channels(:housing),
      stance: "support",
      confidence: 80
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    ctx = result[:user_context]

    assert_equal 1, ctx[:supported_channels].size
    assert_equal "Housing & YIMBY", ctx[:supported_channels].first[:name]
  end

  test "does NOT include recent reads in user context" do
    post = posts(:published_post)
    @user.article_views.create!(
      post: post,
      visited_at: 2.days.ago,
      duration_seconds: 60
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    ctx = result[:user_context]

    assert_nil ctx[:recent_reads], "recent_reads should not be in user context (reading history is not exposed to LLM)"
  end

  test "includes recent digest replies" do
    email = user_emails(:approved_email)
    UserReply.create!(
      digest_email: email,
      user: @user,
      raw_body: "Thanks for the update!",
      extracted_body: "Thanks for the update!",
      processing_status: "processed"
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    ctx = result[:user_context]

    assert ctx[:recent_replies].size >= 1
    assert ctx[:recent_replies].any? { |r| r[:body] == "Thanks for the update!" }
  end

  test "filters out posts the user has already read" do
    post = posts(:published_post)
    @user.article_views.create!(
      post: post,
      visited_at: 1.day.ago,
      duration_seconds: 45
    )

    catalog = [
      { id: post.id, title: "Read Post", channels: ["Housing & YIMBY"] },
      { id: 999, title: "Unread Post", channels: ["Public Safety & Policing"] }
    ]

    result = DigestContextBuilder.build(@user, catalog)
    post_ids = result[:posts].map { |p| p[:id] }

    refute_includes post_ids, post.id, "Already-read post should be filtered out"
    assert_includes post_ids, 999, "Unread post should remain"
  end

  test "enriches posts with channel match data" do
    UserChannelPreference.upsert_preference(
      user: @user,
      channel: channels(:housing),
      stance: "support",
      confidence: 80
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    posts = result[:posts]

    housing_post = posts.find { |p| p[:title] == "Test Post" }
    safety_post = posts.find { |p| p[:title] == "Safety Post" }

    assert_includes housing_post[:user_channel_match], "Housing & YIMBY"
    assert_empty safety_post[:user_channel_match]
  end

  test "returns nil for rejected users" do
    @user.membership.update_columns(status: "rejected")

    result = DigestContextBuilder.build(@user, @post_catalog)
    assert_nil result
  end

  test "returns nil for bounced email" do
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "bounced",
      resend_email_id: "test_#{SecureRandom.hex(4)}"
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    assert_nil result
  end

  test "returns nil for user without email" do
    @user.update_columns(email_address: "")

    result = DigestContextBuilder.build(@user, @post_catalog)
    assert_nil result
  end

  test "handles user with no membership" do
    user = users(:one)
    assert_nil user.membership

    result = DigestContextBuilder.build(user, @post_catalog)

    assert_not_nil result
    ctx = result[:user_context]
    assert_equal "no_membership", ctx[:membership_status]
    assert_equal "No membership record", ctx[:membership_status_context]
  end

  test "membership status context for various statuses" do
    builder = DigestContextBuilder.new(@user, [])

    # Active
    ctx = builder.send(:build_user_context)
    assert_includes ctx[:membership_status_context], "Active member"

    # Applied
    @user.membership.update_columns(status: "applied")
    ctx = DigestContextBuilder.new(@user.reload, []).send(:build_user_context)
    assert_includes ctx[:membership_status_context], "pending review"

    # Approved
    @user.membership.update_columns(status: "approved")
    ctx = DigestContextBuilder.new(@user.reload, []).send(:build_user_context)
    assert_includes ctx[:membership_status_context], "Approved member"
  end

  test "is_first_digest flag" do
    # No digest sent yet
    result = DigestContextBuilder.build(@user, @post_catalog)
    assert_equal true, result[:user_context][:is_first_digest]

    # After sending a digest
    @user.update_columns(last_digest_sent_at: 1.week.ago)
    result = DigestContextBuilder.build(@user.reload, @post_catalog)
    assert_equal false, result[:user_context][:is_first_digest]
  end

  test "includes digest_count of sent emails" do
    # No sent emails yet
    result = DigestContextBuilder.build(@user, @post_catalog)
    assert_equal 0, result[:user_context][:digest_count]

    # Create some sent digest emails (each needs its own run due to unique constraint)
    run1 = DigestRun.create!(frequency: "daily", status: "sent", period_start: 3.days.ago, period_end: 2.days.ago)
    run2 = DigestRun.create!(frequency: "daily", status: "sent", period_start: 2.days.ago, period_end: 1.day.ago)
    run3 = DigestRun.create!(frequency: "daily", status: "sent", period_start: 1.day.ago, period_end: Time.current)
    UserEmail.create!(user: @user, digest_run: run1, email_type: "digest", status: "sent", sent_at: 2.days.ago)
    UserEmail.create!(user: @user, digest_run: run2, email_type: "digest", status: "sent", sent_at: 1.day.ago)
    # Non-sent email should not count
    UserEmail.create!(user: @user, digest_run: run3, email_type: "digest", status: "generated")

    result = DigestContextBuilder.build(@user.reload, @post_catalog)
    assert_equal 2, result[:user_context][:digest_count]
  end

  test "does not modify original post catalog" do
    original_first = @post_catalog.first.dup
    DigestContextBuilder.build(@user, @post_catalog)

    assert_nil @post_catalog.first[:user_has_read]
    assert_equal original_first, @post_catalog.first
  end

  test "skips user with empty post catalog" do
    result = DigestContextBuilder.build(@user, [])
    assert_nil result, "Should skip when no posts to send"
  end

  test "skips user with nil post catalog" do
    result = DigestContextBuilder.build(@user, nil)
    assert_nil result, "Should skip when no posts to send"
  end

  # ─── Deduplication ──────────────────────────────────────

  test "filters out previously sent posts" do
    run = DigestRun.create!(frequency: "daily", status: "sent", period_start: 2.days.ago, period_end: 1.day.ago)
    UserEmail.create!(
      user: @user, digest_run: run, email_type: "digest", status: "sent", sent_at: 1.day.ago,
      post_data: { "posts" => [{ "id" => 1, "title" => "Already Sent" }] }
    )

    catalog = [
      { id: 1, title: "Already Sent", channels: [] },
      { id: 99, title: "Brand New Post", channels: [] }
    ]

    result = DigestContextBuilder.build(@user, catalog)
    post_ids = result[:posts].map { |p| p[:id] }

    refute_includes post_ids, 1, "Previously sent post should be filtered out"
    assert_includes post_ids, 99, "New post should remain"
  end

  test "7-day lookback window for dedup" do
    run = DigestRun.create!(frequency: "daily", status: "sent", period_start: 10.days.ago, period_end: 9.days.ago)
    UserEmail.create!(
      user: @user, digest_run: run, email_type: "digest", status: "sent", sent_at: 9.days.ago,
      post_data: { "posts" => [{ "id" => 1, "title" => "Old Post" }] }
    )

    catalog = [{ id: 1, title: "Old Post", channels: [] }]
    result = DigestContextBuilder.build(@user, catalog)

    assert_not_nil result, "Post sent >7 days ago should not be filtered"
    assert_equal 1, result[:posts].size
  end

  test "previously_sent_post_ids in user_context" do
    run = DigestRun.create!(frequency: "daily", status: "sent", period_start: 2.days.ago, period_end: 1.day.ago)
    UserEmail.create!(
      user: @user, digest_run: run, email_type: "digest", status: "sent", sent_at: 1.day.ago,
      post_data: { "posts" => [{ "id" => 42, "title" => "Sent Post" }] }
    )

    catalog = [{ id: 99, title: "New Post", channels: [] }]
    result = DigestContextBuilder.build(@user, catalog)

    assert_includes result[:user_context][:previously_sent_post_ids], 42
  end

  test "all posts already sent returns nil — skip user" do
    run = DigestRun.create!(frequency: "daily", status: "sent", period_start: 2.days.ago, period_end: 1.day.ago)
    UserEmail.create!(
      user: @user, digest_run: run, email_type: "digest", status: "sent", sent_at: 1.day.ago,
      post_data: { "posts" => [{ "id" => 1, "title" => "Post A" }, { "id" => 2, "title" => "Post B" }] }
    )

    catalog = [
      { id: 1, title: "Post A", channels: [] },
      { id: 2, title: "Post B", channels: [] }
    ]

    result = DigestContextBuilder.build(@user, catalog)
    assert_nil result, "Should skip user when all posts were already sent"
  end

  test "only filters sent emails, not generated or pending" do
    run = DigestRun.create!(frequency: "daily", status: "generating", period_start: 2.days.ago, period_end: 1.day.ago)
    UserEmail.create!(
      user: @user, digest_run: run, email_type: "digest", status: "generated",
      post_data: { "posts" => [{ "id" => 1, "title" => "Not Yet Sent" }] }
    )

    catalog = [{ id: 1, title: "Not Yet Sent", channels: [] }]
    result = DigestContextBuilder.build(@user, catalog)

    assert_not_nil result, "Should not filter posts from non-sent emails"
    assert_equal 1, result[:posts].size
  end

  # ─── engagement tier ──────────────────────────────────────

  test "returns context for negative-tier user (no longer skipped)" do
    user = users(:negative_tier_user)
    assert_equal :negative, user.engagement_tier, "Precondition: user should be negative tier"

    result = DigestContextBuilder.build(user, @post_catalog)
    assert_not_nil result, "Negative-tier users should no longer be skipped — writer service handles them"
    assert_not_nil result[:user_context]
    assert_not_nil result[:posts]
  end

  test "does not include engagement_directive for negative-tier user" do
    user = users(:negative_tier_user)
    result = DigestContextBuilder.build(user, @post_catalog)
    assert_not_nil result
    assert_nil result[:user_context][:engagement_directive]
  end

  test "returns result for positive-tier user" do
    # verified_user has admin rating of 5 → positive tier
    result = DigestContextBuilder.build(@user, @post_catalog)
    assert_not_nil result, "Positive-tier users should be eligible"
  end

  test "includes engagement_directive in user context for positive user" do
    result = DigestContextBuilder.build(@user, @post_catalog)
    ctx = result[:user_context]
    assert_not_nil ctx[:engagement_directive]
    assert_includes ctx[:engagement_directive], "valued community member"
  end

  test "does not include engagement_directive for neutral user" do
    # one has no rated notes → default 3.0 → neutral
    user = users(:one)
    result = DigestContextBuilder.build(user, @post_catalog)
    assert_not_nil result
    assert_nil result[:user_context][:engagement_directive]
  end

  # ─── expertise level ──────────────────────────────────────
  #
  # compute_expertise_level decision tree:
  #   ├─ operator: positions && (essays || memories>=10) && profile>=30
  #   ├─ engaged: positions || essays || digest_count>=10
  #   └─ novice: else

  test "expertise_level is novice for user with no profile or membership data" do
    user = users(:one) # no membership, no profile
    assert_nil user.membership
    result = DigestContextBuilder.build(user, @post_catalog)
    assert_equal "novice", result[:user_context][:expertise_level]
  end

  test "expertise_level is engaged for user with essays only" do
    # Clear any existing profile data that could push to operator
    @user.political_profile&.update!(issue_positions: nil, completeness_score: 0)
    @user.membership.update_columns(why_join: "I care about housing policy",
      civic_issues: nil, grew_up: nil, civic_anger_story: nil, most_broken: nil, influential_leader: nil)
    result = DigestContextBuilder.build(@user.reload, @post_catalog)
    assert_equal "engaged", result[:user_context][:expertise_level]
  end

  test "expertise_level is engaged for user with issue positions only" do
    # Clear essays so we don't hit operator tier
    @user.membership.update_columns(why_join: nil, civic_issues: nil, grew_up: nil,
      civic_anger_story: nil, most_broken: nil, influential_leader: nil)
    profile = @user.ensure_political_profile
    profile.update!(issue_positions: [{ "issue" => "housing", "stance" => "support" }],
      completeness_score: 0)
    result = DigestContextBuilder.build(@user.reload, @post_catalog)
    assert_equal "engaged", result[:user_context][:expertise_level]
  end

  test "expertise_level is engaged for user with 10+ digests sent" do
    # Use a clean user with no profile/essays
    user = users(:one)
    10.times do |i|
      run = DigestRun.create!(frequency: "daily", status: "sent",
        period_start: (12 - i).days.ago, period_end: (11 - i).days.ago)
      UserEmail.create!(user: user, digest_run: run, email_type: "digest",
        status: "sent", sent_at: (11 - i).days.ago)
    end
    result = DigestContextBuilder.build(user.reload, @post_catalog)
    assert_equal "engaged", result[:user_context][:expertise_level]
  end

  # ─── action group context ──────────────────────────────────

  test "includes action group data when catalog provided and flag enabled" do
    catalog = [
      { id: 1, name: "Housing Reform", description: "Housing advocacy", member_count: 5, url: "https://garryslist.org/action_groups/1" }
    ]

    result = DigestContextBuilder.build(@user, @post_catalog, action_group_catalog: catalog)
    ctx = result[:user_context]

    assert_equal catalog, ctx[:action_groups]
  end

  test "includes joined action group IDs" do
    group = action_groups(:fraud_in_california)
    # verified_user already has a membership to fraud_in_california via fixture
    catalog = [
      { id: group.id, name: group.name, description: group.description, member_count: 1, url: "https://garryslist.org/action_groups/#{group.id}" }
    ]

    result = DigestContextBuilder.build(@user, @post_catalog, action_group_catalog: catalog)
    ctx = result[:user_context]

    assert_includes ctx[:joined_action_group_ids], group.id
  end

  test "includes civic_issues_selected from membership" do
    @user.membership.update_columns(civic_issues_selected: ["Housing", "Education"].to_json)
    catalog = [{ id: 1, name: "Test", description: "Test", member_count: 0, url: "https://garryslist.org/action_groups/1" }]

    result = DigestContextBuilder.build(@user.reload, @post_catalog, action_group_catalog: catalog)
    ctx = result[:user_context]

    assert_equal ["Housing", "Education"], ctx[:civic_issues_selected]
  end

  test "omits action group data when catalog is nil" do
    result = DigestContextBuilder.build(@user, @post_catalog, action_group_catalog: nil)
    ctx = result[:user_context]

    assert_nil ctx[:action_groups]
    assert_nil ctx[:joined_action_group_ids]
  end

  test "omits action group data when feature flag is disabled" do
    FeatureFlag.find_by(key: "digest_action_group_cta").update!(enabled: false)
    catalog = [{ id: 1, name: "Test", description: "Test", member_count: 0, url: "https://garryslist.org/action_groups/1" }]

    result = DigestContextBuilder.build(@user, @post_catalog, action_group_catalog: catalog)
    ctx = result[:user_context]

    assert_nil ctx[:action_groups]
  end

  test "expertise_level is operator for full profile with essays and completeness >= 30" do
    profile = @user.ensure_political_profile
    profile.update!(
      issue_positions: [{ "issue" => "housing", "stance" => "support" }],
      completeness_score: 35
    )
    @user.membership.update_columns(why_join: "I care about housing policy")
    result = DigestContextBuilder.build(@user.reload, @post_catalog)
    assert_equal "operator", result[:user_context][:expertise_level]
  end

  # ─── Previous subjects dedup ──────────────────────────────

  test "previous_subjects returns recent sent digest subjects" do
    run = DigestRun.create!(frequency: "weekly", status: "sent", period_start: 5.days.ago, period_end: 2.days.ago)
    UserEmail.create!(
      user: @user, digest_run: run, email_type: "digest", status: "sent", sent_at: 3.days.ago,
      generated_subject: "Grandpa Vicha leads the charge"
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    subjects = result[:user_context][:previous_subjects]

    assert_not_nil subjects
    assert_equal 1, subjects.size
    assert_equal "Grandpa Vicha leads the charge", subjects.first[:subject]
  end

  test "previous_subjects excludes blank subjects" do
    run1 = DigestRun.create!(frequency: "weekly", status: "sent", period_start: 5.days.ago, period_end: 4.days.ago)
    UserEmail.create!(
      user: @user, digest_run: run1, email_type: "digest", status: "sent", sent_at: 3.days.ago,
      generated_subject: nil
    )
    run2 = DigestRun.create!(frequency: "weekly", status: "sent", period_start: 4.days.ago, period_end: 2.days.ago)
    UserEmail.create!(
      user: @user, digest_run: run2, email_type: "digest", status: "sent", sent_at: 2.days.ago,
      generated_subject: "Housing bill passes"
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    subjects = result[:user_context][:previous_subjects]

    assert_equal 1, subjects.size
    assert_equal "Housing bill passes", subjects.first[:subject]
  end

  test "previous_subjects respects 14-day lookback window" do
    run = DigestRun.create!(frequency: "weekly", status: "sent", period_start: 20.days.ago, period_end: 16.days.ago)
    UserEmail.create!(
      user: @user, digest_run: run, email_type: "digest", status: "sent", sent_at: 16.days.ago,
      generated_subject: "Old subject beyond window"
    )

    result = DigestContextBuilder.build(@user, @post_catalog)
    subjects = result[:user_context][:previous_subjects]

    # build_previous_subjects returns [], which build_user_context's .reject strips from the hash
    assert_nil subjects, "Subjects older than 14 days should be excluded (empty array stripped by context builder)"
  end

  # ─── Relevance scoring error handling ──────────────────────

  test "connection timeout in relevance scoring raises instead of silently degrading" do
    # Stub has_interest_signals? to force compute_relevance_scores to call the API
    DigestContextBuilder.any_instance.stubs(:has_interest_signals?).returns(true)
    ContentRelevanceService.stubs(:for_user).raises(Faraday::TimeoutError.new("connection timed out"))

    assert_raises(Faraday::TimeoutError) do
      DigestContextBuilder.build(@user, @post_catalog)
    end
  end

  test "rate limit in relevance scoring degrades gracefully" do
    DigestContextBuilder.any_instance.stubs(:has_interest_signals?).returns(true)
    ContentRelevanceService.stubs(:for_user).raises(Faraday::TooManyRequestsError.new(nil, { status: 429 }))

    result = DigestContextBuilder.build(@user, @post_catalog)
    assert_not_nil result, "Should still build context when rate limited"
  end

  test "connection failure in relevance scoring degrades gracefully" do
    DigestContextBuilder.any_instance.stubs(:has_interest_signals?).returns(true)
    ContentRelevanceService.stubs(:for_user).raises(Faraday::ConnectionFailed.new("connection refused"))

    result = DigestContextBuilder.build(@user, @post_catalog)
    assert_not_nil result, "Should still build context when connection fails"
  end
end
