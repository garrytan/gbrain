require "test_helper"

class DigestWriterServiceTest < ActiveSupport::TestCase
  setup do
    @run = digest_runs(:ready_for_review_run)
    @run.update!(post_catalog: [
      { id: 1, title: "Test Post", tldr: "About testing", url: "https://garryslist.org/posts/test",
        channels: ["Housing"], view_count_7d: 100, published_at: "Feb 10" }
    ])

    @digest_email = user_emails(:pending_email)

    # Stub LLM to return valid tool use response
    stub_digest_writer_response(
      subject: "Housing bill drops this week",
      body: "Hi Verified - here's what's happening.\n\n[Test Post](https://garryslist.org/posts/test)\n\n-Garry\nFounder, garryslist.org"
    )
  end

  test "generates email with subject and body from LLM" do
    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_equal "generated", @digest_email.status
    assert_equal "Housing bill drops this week", @digest_email.generated_subject
    assert_includes @digest_email.generated_body, "Hi Verified"
    assert_includes @digest_email.generated_body, "-Garry"
    assert_not_nil @digest_email.generated_at
  end

  test "stores LLM debug fields" do
    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_equal AppConstants.channel_model(:digest), @digest_email.llm_model
    assert_not_nil @digest_email.llm_prompt
    assert_not_nil @digest_email.llm_response
    assert_not_nil @digest_email.llm_duration_ms
  end

  test "stores user context snapshot" do
    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_not_nil @digest_email.user_context
    assert_equal "active", @digest_email.membership_status
  end

  test "falls back to static email on LLM failure" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API down")

    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_equal "generated", @digest_email.status
    assert_equal "This week on Garry's List", @digest_email.generated_subject
    assert_includes @digest_email.generated_body, "Hi Verified"
    assert_includes @digest_email.generated_body, "-Garry"
    assert_includes @digest_email.error_message, "API down"
  end

  test "falls back to static email on malformed response" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "I can't generate this",
      tool_use: nil
    })

    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_equal "generated", @digest_email.status
    assert_equal "This week on Garry's List", @digest_email.generated_subject
    assert_includes @digest_email.error_message, "Failed to parse"
  end

  test "skips email for ineligible user" do
    # Create a bounced email event
    EmailEvent.create!(
      email_address: @digest_email.user.email_address,
      event_type: "bounced",
      resend_email_id: "test_#{SecureRandom.hex(4)}"
    )

    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_equal "skipped", @digest_email.status
  end

  test "includes post catalog from digest run" do
    called_with_messages = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |args|
      called_with_messages = args[:messages]
      true
    end.returns({
      tool_use: [{
        name: "write_digest_email",
        input: { subject: "Test", body: "Test body" }
      }]
    })

    service = DigestWriterService.new(@digest_email)
    service.generate!

    assert_not_nil called_with_messages
    user_msg = called_with_messages.first[:content]
    assert_includes user_msg, "Test Post"
  end

  test "fallback email includes post links" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "fail")

    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_includes @digest_email.generated_body, "[Test Post](https://garryslist.org/posts/test)"
  end

  test "skips user when post catalog is empty" do
    @run.update!(post_catalog: [])

    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_equal "skipped", @digest_email.status
  end

  # ─── Section 2b: No-membership users ─────────────────────

  test "generates email for user without membership" do
    user = users(:one)
    assert_nil user.membership, "Precondition: user(:one) should have no membership"

    email = UserEmail.create!(
      digest_run: @run,
      user: user,
      status: "pending",
      email_type: "digest",
      user_context: {},
      post_data: {}
    )

    service = DigestWriterService.new(email)
    service.generate!

    email.reload
    assert_equal "generated", email.status
    assert_equal "Housing bill drops this week", email.generated_subject
    assert_equal "no_membership", email.membership_status
    assert_not_nil email.generated_at
  end

  test "includes apply URL in prompt for no-membership user" do
    # Disable action group CTA so the subscriber pitch section is active
    FeatureFlag.find_by(key: "digest_action_group_cta").update!(enabled: false)

    user = users(:one)
    captured_system = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |args|
      captured_system = args[:system]
      true
    end.returns({
      tool_use: [{
        name: "write_digest_email",
        input: { subject: "Test", body: "Test body" }
      }]
    })

    email = UserEmail.create!(
      digest_run: @run,
      user: user,
      status: "pending",
      email_type: "digest",
      user_context: {},
      post_data: {}
    )

    DigestWriterService.new(email).generate!

    assert_not_nil captured_system
    assert_includes captured_system, "garryslist.org/membership", "System prompt should include apply URL for non-members"
  end

  # ─── Section 3: Output sanitization ──────────────────────

  test "logs banned phrases but does not retry" do
    call_count = 0
    AnthropicAdapter.any_instance.stubs(:chat).with do |_args|
      call_count += 1
      true
    end.returns({
      tool_use: [{
        name: "write_digest_email",
        input: { subject: "Test subject", body: "Hi there, here's the kicker about housing.\n\n-Garry\nFounder, garryslist.org" }
      }],
      usage: { input_tokens: 3500, output_tokens: 500 }
    })

    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_equal "generated", @digest_email.status
    assert_equal 1, call_count, "Expected LLM to be called once (no retry on banned phrases)"
    assert_includes @digest_email.generated_body, "here's the kicker"
  end

  # ─── Section 4: build_apply_url ──────────────────────────

  test "build_apply_url returns nil for active members" do
    service = DigestWriterService.new(@digest_email)
    user_context = { membership_status: "active" }

    url = service.send(:build_apply_url, user_context)

    assert_nil url
  end

  test "build_apply_url returns nil for applied members" do
    service = DigestWriterService.new(@digest_email)
    user_context = { membership_status: "applied" }

    url = service.send(:build_apply_url, user_context)

    assert_nil url
  end

  test "build_apply_url returns URL for no_membership users" do
    service = DigestWriterService.new(@digest_email)
    user_context = { membership_status: "no_membership" }

    url = service.send(:build_apply_url, user_context)

    assert_equal "https://garryslist.org/membership", url
  end

  test "build_apply_url returns URL for draft without TOS" do
    user = @digest_email.user
    user.update_columns(accepted_tos_at: nil)

    service = DigestWriterService.new(@digest_email)
    user_context = { membership_status: "draft" }

    url = service.send(:build_apply_url, user_context)

    assert_equal "https://garryslist.org/membership", url
  end

  test "build_apply_url returns nil for draft WITH TOS" do
    user = @digest_email.user
    assert_not_nil user.accepted_tos_at # fixture has TOS accepted

    service = DigestWriterService.new(@digest_email)
    user_context = { membership_status: "draft" }

    url = service.send(:build_apply_url, user_context)

    assert_nil url
  end

  test "build_apply_url uses context status not user membership status" do
    # User is active but context says draft (simulates seam disagreement)
    user = @digest_email.user
    user.update_columns(accepted_tos_at: nil)

    service = DigestWriterService.new(@digest_email)
    user_context = { membership_status: "draft" }

    url = service.send(:build_apply_url, user_context)
    assert_equal "https://garryslist.org/membership", url

    # Same user, context says active — should NOT show apply URL
    url = service.send(:build_apply_url, { membership_status: "active" })
    assert_nil url
  end

  # ─── Section 5: post_data + article_selections persistence ────────

  test "persists enriched post_data with posts and article_selections" do
    selections = [
      { "post_id" => 1, "reason" => "Matches their housing interest" },
      { "post_id" => 2, "reason" => "Education is their top issue" }
    ]

    stub_digest_writer_response(
      subject: "Housing bill drops",
      body: "Hi Verified.\n\n-Garry\nFounder, garryslist.org",
      article_selections: selections,
      personal_references: { "essay_references" => ["why_join"], "memory_references" => [] }
    )

    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_equal "generated", @digest_email.status

    # post_data should have both enriched posts (from context) and article_selections (from LLM)
    post_data = @digest_email.post_data
    assert post_data.key?("posts") || post_data.key?(:posts), "post_data should contain 'posts' key"
    assert_equal selections, post_data["article_selections"]

    # personal_references should be persisted
    refs = @digest_email.personal_references
    assert_includes refs["essay_references"], "why_join"
  end

  test "stores empty article_selections when LLM omits field" do
    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_equal [], @digest_email.post_data["article_selections"]
  end

  # ─── Section 5b: action_group_cta validation + persistence ────────

  test "appends action group CTA block to email body for valid group" do
    stub_digest_writer_response(
      subject: "Housing bill drops",
      body: "Hi Verified.\n\n**[Test Post](https://garryslist.org/posts/test)**\n\n-Garry\nFounder, garryslist.org",
      action_group_cta: { "action_group_name" => "Fraud in California", "reason" => "you care about government accountability" }
    )

    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    body = @digest_email.generated_body

    # CTA block is present with correct format
    assert_includes body, "Also big news - we're launching Action Groups"
    assert_includes body, "You seem like a great fit for Fraud in California because you care about government accountability."
    assert_includes body, "Want to join for next week's meeting? -> [Fraud in California Action Group]("
    assert_includes body, "/action_groups/"

    # CTA is before the sign-off
    cta_pos = body.index("Also big news")
    signoff_pos = body.index("-Garry")
    assert cta_pos < signoff_pos, "CTA should appear before sign-off"

    # post_data has the cta tracked
    cta = @digest_email.post_data["action_group_cta"]
    assert_equal "Fraud in California", cta["action_group_name"]
  end

  test "non-member gets apply link instead of group link in CTA" do
    user = users(:one)
    assert_nil user.membership

    email = UserEmail.create!(
      digest_run: @run,
      user: user,
      status: "pending",
      email_type: "digest",
      membership_status: "no_membership",
      user_context: {},
      post_data: {}
    )

    stub_digest_writer_response(
      subject: "Housing bill drops",
      body: "Hi there.\n\n-Garry\nFounder, garryslist.org",
      action_group_cta: { "action_group_name" => "Fraud in California", "reason" => "you care about accountability" }
    )

    DigestWriterService.new(email).generate!
    email.reload

    assert_includes email.generated_body, "Finish your application to become a Garry's List member"
    assert_includes email.generated_body, "garryslist.org/membership"
    refute_includes email.generated_body, "/action_groups/"
  end

  test "strips hallucinated action group name — no CTA appended" do
    stub_digest_writer_response(
      subject: "Housing bill drops",
      body: "Hi Verified.\n\n-Garry\nFounder, garryslist.org",
      action_group_cta: { "action_group_name" => "Nonexistent Group", "reason" => "Made up" }
    )

    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_nil @digest_email.post_data["action_group_cta"]
    refute_includes @digest_email.generated_body, "Also big news"
  end

  test "no CTA appended when LLM omits action_group_cta field" do
    stub_digest_writer_response(
      subject: "Housing bill drops",
      body: "Hi Verified.\n\n-Garry\nFounder, garryslist.org"
    )

    service = DigestWriterService.new(@digest_email)
    service.generate!

    @digest_email.reload
    assert_nil @digest_email.post_data["action_group_cta"]
    refute_includes @digest_email.generated_body, "Also big news"
  end

  # ─── Section 6: Negative-tier static listing ──────────────

  test "generates static listing for negative-tier user without LLM call" do
    user = users(:negative_tier_user)
    assert_equal :negative, user.engagement_tier, "Precondition: user should be negative tier"

    email = UserEmail.create!(
      digest_run: @run,
      user: user,
      status: "pending",
      email_type: "digest",
      user_context: {},
      post_data: {}
    )

    # LLM should NOT be called
    AnthropicAdapter.any_instance.expects(:chat).never

    DigestWriterService.new(email).generate!

    email.reload
    assert_equal "generated", email.status
    assert_includes email.generated_body, "Hi #{user.first_name}"
    assert_includes email.generated_body, "-Garry"
    assert_includes email.generated_body, "Founder, garryslist.org"
    assert_includes email.generated_body, "Test Post"
    assert_includes email.generated_body, "https://garryslist.org/posts/test"
    assert_nil email.llm_prompt, "No LLM call should be made for negative-tier users"
    assert_nil email.llm_model, "No LLM model should be recorded"
    assert_nil email.error_message, "Should not be an error — this is intentional"
    assert_not_nil email.generated_at
    assert_equal "active", email.membership_status
    # Verify context fields are saved (exits before normal save point)
    assert_not_nil email.user_context, "user_context should be persisted"
    assert email.post_data.key?("posts") || email.post_data.key?(:posts), "post_data should contain posts"
  end

  test "negative-tier static email uses correct subject for daily frequency" do
    user = users(:negative_tier_user)
    @run.update!(frequency: "daily")

    email = UserEmail.create!(
      digest_run: @run,
      user: user,
      status: "pending",
      email_type: "digest",
      user_context: {},
      post_data: {}
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    DigestWriterService.new(email).generate!
    email.reload

    assert_equal "Today on Garry's List", email.generated_subject
  end

  test "negative-tier static email uses correct subject for weekly frequency" do
    user = users(:negative_tier_user)
    @run.update!(frequency: "weekly")

    email = UserEmail.create!(
      digest_run: @run,
      user: user,
      status: "pending",
      email_type: "digest",
      user_context: {},
      post_data: {}
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    DigestWriterService.new(email).generate!
    email.reload

    assert_equal "This week on Garry's List", email.generated_subject
  end

  test "negative-tier user with all posts deduped is skipped" do
    user = users(:negative_tier_user)
    assert_equal :negative, user.engagement_tier, "Precondition"

    # Mark the only post in the catalog as already sent
    sent_run = DigestRun.create!(frequency: "daily", status: "sent", period_start: 2.days.ago, period_end: 1.day.ago)
    UserEmail.create!(
      user: user, digest_run: sent_run, email_type: "digest", status: "sent", sent_at: 1.day.ago,
      post_data: { "posts" => [{ "id" => 1, "title" => "Test Post" }] }
    )

    email = UserEmail.create!(
      digest_run: @run,
      user: user,
      status: "pending",
      email_type: "digest",
      user_context: {},
      post_data: {}
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    DigestWriterService.new(email).generate!
    email.reload

    assert_equal "skipped", email.status, "Should skip when all posts are already sent, even for negative-tier"
  end

  private

  def stub_digest_writer_response(subject:, body:, article_selections: [], personal_references: {}, action_group_cta: nil)
    input = { subject: subject, body: body, personal_references: personal_references, article_selections: article_selections }
    input[:action_group_cta] = action_group_cta if action_group_cta
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{
        name: "write_digest_email",
        input: input
      }],
      usage: { input_tokens: 3500, output_tokens: 500 }
    })
  end
end
