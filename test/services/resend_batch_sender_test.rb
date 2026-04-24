require "test_helper"

class ResendBatchSenderTest < ActiveSupport::TestCase
  setup do
    @sender = ResendBatchSender.new
    # Force batch path (test env uses :test delivery method)
    @sender.stubs(:use_resend_batch?).returns(true)
    # Create test user emails — use the existing fixture as template
    @user = users(:regular_user)
    @emails = 5.times.map do |i|
      UserEmail.create!(
        user: @user,
        email_type: "welcome",
        status: "approved",
        approved_at: Time.current,
        generated_subject: "Welcome #{i}",
        generated_body: "Body #{i}",
        user_context: "{}",
        post_data: "{}"
      )
    end

    # Stub Resend::Mailer to avoid needing API key
    @mock_mailer = mock("resend_mailer")
    Resend::Mailer.stubs(:new).returns(@mock_mailer)
  end

  def stub_mailer_and_batch(emails, response)
    emails.each do |email|
      mail_msg = Mail::Message.new(to: @user.email_address, subject: email.subject, from: "test@example.com")
      @mock_mailer.stubs(:build_resend_params).with(mail_msg).returns({
        to: [@user.email_address], subject: email.subject, from: "test@example.com", html: "<p>#{email.body}</p>"
      })
    end
    # Stub build_resend_params to accept any argument
    @mock_mailer.stubs(:build_resend_params).returns({
      to: [@user.email_address], subject: "Welcome", from: "test@example.com", html: "<p>Hi</p>"
    })
    Resend::Batch.stubs(:send).returns(response)
  end

  # ─── Happy path ────────────────────────────────────────────────

  test "sends emails and marks sent with message IDs" do
    data = @emails.map.with_index { |_, i| { id: "re_#{i}" } }
    stub_mailer_and_batch(@emails, { data: data, errors: [] })

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    results = @sender.send_batch!(@emails, mailer_method: mailer)

    assert_equal 5, results[:sent]
    assert_equal 0, results[:failed]
    assert_equal 0, results[:skipped]

    @emails.each_with_index do |email, i|
      email.reload
      assert_equal "sent", email.status
      assert_equal "re_#{i}", email.sent_message_id
      assert_not_nil email.sent_at
    end
  end

  # ─── Filtering ─────────────────────────────────────────────────

  test "skips bounced emails" do
    # Mark user's email as bounced
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "bounced",
      resend_email_id: "re_bounce"
    )

    data = @emails.map.with_index { |_, i| { id: "re_#{i}" } }
    stub_mailer_and_batch(@emails, { data: data, errors: [] })

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    results = @sender.send_batch!(@emails, mailer_method: mailer)

    # All should be skipped since user is bounced
    assert_equal 5, results[:skipped]
    assert_equal 0, results[:sent]
  end

  # ─── Frozen-blocks sendability (GenericEmailRun post-consolidation) ────

  test "sends GenericEmailRun email with frozen blocks even when body is blank" do
    # Post-approval snapshot: user_email.blocks is populated, generated_body
    # is blank (static run). The guard must not treat blank body as failure.
    run = GenericEmailRun.create!(
      name: "Static",
      email_type: "initial_invite",
      status: "ready_for_review",
      blocks: [{ "id" => "t", "type" => "text", "style" => "body", "content" => "body" }]
    )
    frozen = UserEmail.create!(
      user: @user,
      generic_email_run: run,
      email_type: "generic",
      status: "approved",
      approved_at: Time.current,
      generated_subject: "Static",
      generated_body: "",
      blocks: [
        { "id" => "g", "type" => "greeting", "role" => "system" },
        { "id" => "t", "type" => "text", "style" => "body", "content" => "body" },
        { "id" => "u", "type" => "unsubscribe", "role" => "system" }
      ],
      user_context: {},
      post_data: {}
    )

    stub_mailer_and_batch([frozen], { data: [{ id: "re_ok" }], errors: [] })
    mailer = ->(e) { Mail::Message.new(to: @user.email_address, subject: e.subject) }
    results = @sender.send_batch!([frozen], mailer_method: mailer)

    assert_equal 1, results[:sent]
    frozen.reload
    assert_equal "sent", frozen.status
  end

  test "fails send when both frozen blocks and body are absent" do
    run = GenericEmailRun.create!(
      name: "Empty", email_type: "initial_invite", status: "ready_for_review", blocks: []
    )
    empty = UserEmail.create!(
      user: @user, generic_email_run: run, email_type: "generic",
      status: "approved", approved_at: Time.current,
      generated_subject: "Empty", generated_body: "",
      blocks: nil, user_context: {}, post_data: {}
    )

    mailer = ->(e) { Mail::Message.new(to: @user.email_address, subject: e.subject) }
    results = @sender.send_batch!([empty], mailer_method: mailer)

    empty.reload
    assert_equal "failed", empty.status
    assert_equal "Cannot send: no email body", empty.error_message
  end

  # ─── Permissive partial failure ────────────────────────────────

  test "handles partial failure in permissive mode" do
    # Index 2 fails validation, rest succeed
    response = {
      data: [{ id: "re_0" }, { id: "re_1" }, { id: "re_3" }, { id: "re_4" }],
      errors: [{ index: 2, message: "Invalid 'to' address" }]
    }
    stub_mailer_and_batch(@emails, response)

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    results = @sender.send_batch!(@emails, mailer_method: mailer)

    assert_equal 4, results[:sent]
    assert_equal 1, results[:failed]

    # Verify the failed email
    @emails[2].reload
    assert_equal "failed", @emails[2].status
    assert_includes @emails[2].error_message, "Invalid 'to' address"

    # Verify success IDs are correctly mapped (not off-by-one)
    @emails[0].reload
    assert_equal "re_0", @emails[0].sent_message_id
    @emails[1].reload
    assert_equal "re_1", @emails[1].sent_message_id
    @emails[3].reload
    assert_equal "re_3", @emails[3].sent_message_id
    @emails[4].reload
    assert_equal "re_4", @emails[4].sent_message_id
  end

  # ─── Rate limit retry ─────────────────────────────────────────

  test "retries rate-limited chunk" do
    rate_limit_error = Resend::Error::RateLimitExceededError.new("Too many requests", 429, { "retry-after" => "0" })
    success_response = { data: @emails.map.with_index { |_, i| { id: "re_#{i}" } }, errors: [] }

    @mock_mailer.stubs(:build_resend_params).returns({
      to: [@user.email_address], subject: "Welcome", from: "test@example.com", html: "<p>Hi</p>"
    })
    # First call raises, second succeeds
    Resend::Batch.stubs(:send).raises(rate_limit_error).then.returns(success_response)

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }

    # Stub sleep to avoid actually waiting
    @sender.stubs(:sleep)

    results = @sender.send_batch!(@emails, mailer_method: mailer)

    assert_equal 5, results[:sent]
    assert_equal 0, results[:failed]
  end

  test "marks chunk failed after rate limit retry exhaustion" do
    rate_limit_error = Resend::Error::RateLimitExceededError.new("Too many requests", 429, { "retry-after" => "0" })

    @mock_mailer.stubs(:build_resend_params).returns({
      to: [@user.email_address], subject: "Welcome", from: "test@example.com", html: "<p>Hi</p>"
    })
    Resend::Batch.stubs(:send).raises(rate_limit_error)

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    @sender.stubs(:sleep)

    results = @sender.send_batch!(@emails, mailer_method: mailer)

    assert_equal 0, results[:sent]
    assert_equal 5, results[:failed]
    assert results[:errors].any? { |e| e[:error].include?("RateLimitExceeded") }

    @emails.each do |email|
      email.reload
      assert_equal "failed", email.status
      assert_includes email.error_message, "RateLimitExceeded"
    end
  end

  # ─── Chunk-level errors ────────────────────────────────────────

  test "continues after failed chunk" do
    # Create 3 emails per chunk (set chunk size to 2 for testing)
    ResendBatchSender.send(:remove_const, :CHUNK_SIZE) if ResendBatchSender.const_defined?(:CHUNK_SIZE, false)
    ResendBatchSender.const_set(:CHUNK_SIZE, 2)

    emails = @emails.first(3) # 2 chunks: [2, 1]

    @mock_mailer.stubs(:build_resend_params).returns({
      to: [@user.email_address], subject: "Welcome", from: "test@example.com", html: "<p>Hi</p>"
    })

    # Chunk 0 succeeds, chunk 1 fails
    success_response = { data: [{ id: "re_0" }, { id: "re_1" }], errors: [] }
    error = Resend::Error::InternalServerError.new("Server Error", 500)

    Resend::Batch.stubs(:send).returns(success_response).then.raises(error)

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    @sender.stubs(:sleep)

    results = @sender.send_batch!(emails, mailer_method: mailer)

    assert_equal 2, results[:sent]
    assert_equal 1, results[:failed]
  ensure
    ResendBatchSender.send(:remove_const, :CHUNK_SIZE)
    ResendBatchSender.const_set(:CHUNK_SIZE, 100)
  end

  # ─── Bug C: nil/short data array ─────────────────────────────

  test "handles response with fewer data items than successes" do
    # Resend returns data for only 3 of 5 successful emails
    response = {
      data: [{ id: "re_0" }, { id: "re_1" }, { id: "re_2" }],
      errors: []
    }
    stub_mailer_and_batch(@emails, response)

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    results = @sender.send_batch!(@emails, mailer_method: mailer)

    # All 5 should be marked sent, even though only 3 have resend IDs
    assert_equal 5, results[:sent]
    assert_equal 0, results[:failed]

    @emails[0].reload
    assert_equal "re_0", @emails[0].sent_message_id
    @emails[1].reload
    assert_equal "re_1", @emails[1].sent_message_id
    @emails[2].reload
    assert_equal "re_2", @emails[2].sent_message_id
    # Emails 3 and 4 are sent but lack resend IDs
    @emails[3].reload
    assert_equal "sent", @emails[3].status
    assert_nil @emails[3].sent_message_id
    @emails[4].reload
    assert_equal "sent", @emails[4].status
    assert_nil @emails[4].sent_message_id
  end

  test "handles response with empty data array" do
    response = { data: [], errors: [] }
    stub_mailer_and_batch(@emails, response)

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    results = @sender.send_batch!(@emails, mailer_method: mailer)

    # All marked sent even with no data (we know they were sent, just no IDs)
    assert_equal 5, results[:sent]
    @emails.each do |email|
      email.reload
      assert_equal "sent", email.status
      assert_nil email.sent_message_id
    end
  end

  test "handles response with nil data" do
    response = { data: nil, errors: [] }
    stub_mailer_and_batch(@emails, response)

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    results = @sender.send_batch!(@emails, mailer_method: mailer)

    assert_equal 5, results[:sent]
  end

  # ─── Retry: InternalServerError is now transient ───────────────

  test "retries InternalServerError and succeeds" do
    error = Resend::Error::InternalServerError.new("Server Error", 500)
    success_response = { data: @emails.map.with_index { |_, i| { id: "re_#{i}" } }, errors: [] }

    @mock_mailer.stubs(:build_resend_params).returns({
      to: [@user.email_address], subject: "Welcome", from: "test@example.com", html: "<p>Hi</p>"
    })
    # First call fails, second succeeds
    Resend::Batch.stubs(:send).raises(error).then.returns(success_response)

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    @sender.stubs(:sleep)

    results = @sender.send_batch!(@emails, mailer_method: mailer)

    assert_equal 5, results[:sent]
    assert_equal 0, results[:failed]
  end

  test "marks chunk failed after InternalServerError exhausts retries" do
    error = Resend::Error::InternalServerError.new("Server Error", 500)

    @mock_mailer.stubs(:build_resend_params).returns({
      to: [@user.email_address], subject: "Welcome", from: "test@example.com", html: "<p>Hi</p>"
    })
    Resend::Batch.stubs(:send).raises(error)

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    @sender.stubs(:sleep)

    results = @sender.send_batch!(@emails, mailer_method: mailer)

    assert_equal 0, results[:sent]
    assert_equal 5, results[:failed]
    assert results[:errors].any? { |e| e[:error].include?("InternalServerError") }
  end

  # ─── Non-transient errors fail immediately ─────────────────────

  test "non-transient error fails immediately without retry" do
    error = Resend::Error::InvalidRequestError.new("Bad request", 400) rescue StandardError.new("Bad request")

    @mock_mailer.stubs(:build_resend_params).returns({
      to: [@user.email_address], subject: "Welcome", from: "test@example.com", html: "<p>Hi</p>"
    })
    Resend::Batch.stubs(:send).raises(StandardError, "Unexpected error")

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    @sender.stubs(:sleep)

    results = @sender.send_batch!(@emails, mailer_method: mailer)

    assert_equal 0, results[:sent]
    assert_equal 5, results[:failed]
    # Should NOT have retried (sleep should not have been called)
  end

  # ─── Side effects ──────────────────────────────────────────────

  test "calls on_sent callback for each sent email" do
    data = @emails.map.with_index { |_, i| { id: "re_#{i}" } }
    stub_mailer_and_batch(@emails, { data: data, errors: [] })

    callback_emails = []
    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    on_sent = ->(email) { callback_emails << email }

    @sender.send_batch!(@emails, mailer_method: mailer, on_sent: on_sent)

    assert_equal 5, callback_emails.size
    assert_equal @emails.map(&:id).sort, callback_emails.map(&:id).sort
  end

  test "does NOT call on_sent for failed emails" do
    response = {
      data: [{ id: "re_0" }],
      errors: [{ index: 1, message: "Bad address" }]
    }
    emails = @emails.first(2)
    stub_mailer_and_batch(emails, response)

    callback_emails = []
    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    on_sent = ->(email) { callback_emails << email }

    @sender.send_batch!(emails, mailer_method: mailer, on_sent: on_sent)

    assert_equal 1, callback_emails.size
    assert_equal emails[0].id, callback_emails[0].id
  end

  # ─── Idempotency ───────────────────────────────────────────────

  test "re-sending only sends approved emails (idempotent)" do
    # First run: mark first 2 as sent
    @emails[0].update!(status: "sent", sent_at: Time.current)
    @emails[1].update!(status: "sent", sent_at: Time.current)

    remaining = @emails.select { |e| e.reload.status == "approved" }
    data = remaining.map.with_index { |_, i| { id: "re_retry_#{i}" } }
    stub_mailer_and_batch(remaining, { data: data, errors: [] })

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    results = @sender.send_batch!(remaining, mailer_method: mailer)

    assert_equal 3, results[:sent]
    assert_equal 0, results[:skipped]
  end

  # ─── Staging redirect ─────────────────────────────────────────

  test "rewrites to and subject in staging environment" do
    Rails.env.stubs(:staging?).returns(true)

    data = @emails.map.with_index { |_, i| { id: "re_#{i}" } }
    stub_mailer_and_batch(@emails, { data: data, errors: [] })

    sent_params = []
    Resend::Batch.stubs(:send).with do |params, **_opts|
      sent_params = params
      true
    end.returns({ data: data, errors: [] })

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    @sender.send_batch!(@emails, mailer_method: mailer)

    assert sent_params.all? { |p| p[:to] == [StagingRedirectInterceptor::STAGING_RECIPIENT] },
      "All emails should be redirected to staging recipient"
    assert sent_params.all? { |p| p[:subject].start_with?("[STAGING]") },
      "All subjects should have [STAGING] prefix"
  end

  test "does not rewrite to and subject in non-staging environment" do
    Rails.env.stubs(:staging?).returns(false)

    data = @emails.map.with_index { |_, i| { id: "re_#{i}" } }
    stub_mailer_and_batch(@emails, { data: data, errors: [] })

    sent_params = []
    Resend::Batch.stubs(:send).with do |params, **_opts|
      sent_params = params
      true
    end.returns({ data: data, errors: [] })

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    @sender.send_batch!(@emails, mailer_method: mailer)

    assert sent_params.all? { |p| p[:to] == [@user.email_address] },
      "Emails should go to real recipients in non-staging"
    assert sent_params.none? { |p| p[:subject].start_with?("[STAGING]") },
      "Subjects should not have [STAGING] prefix"
  end

  # ─── Per-email headers (List-Unsubscribe) ─────────────────────

  test "render_all produces per-email headers not stale memoized ones" do
    # Unstub Resend::Mailer so we use real instances (no API calls in build_resend_params)
    Resend::Mailer.unstub(:new)
    original_api_key = Resend.api_key
    Resend.api_key = "re_test_fake_key"

    emails = @emails.first(2)

    # Build real Mail::Messages with different List-Unsubscribe headers
    token_1 = "token_for_user_1"
    token_2 = "token_for_user_2"

    mailer = ->(email) {
      idx = emails.index(email)
      token = idx == 0 ? token_1 : token_2
      msg = Mail::Message.new(
        to: @user.email_address,
        subject: email.subject,
        from: "test@example.com"
      )
      msg.body = "<p>Hello</p>"
      msg.content_type = "text/html"
      msg["List-Unsubscribe"] = "<https://garryslist.org/unsubscribe/one_click/#{token}>"
      msg["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
      msg
    }

    rendered = @sender.send(:render_all, emails, mailer)

    assert_equal 2, rendered.size

    headers_1 = rendered[0][:params][:headers]
    headers_2 = rendered[1][:params][:headers]

    # Both emails should have List-Unsubscribe headers
    assert headers_1.key?("List-Unsubscribe"), "Email 1 missing List-Unsubscribe header"
    assert headers_2.key?("List-Unsubscribe"), "Email 2 missing List-Unsubscribe header"

    # Headers should contain different tokens (not memoized from email #1)
    assert_includes headers_1["List-Unsubscribe"], token_1
    assert_includes headers_2["List-Unsubscribe"], token_2
    refute_equal headers_1["List-Unsubscribe"], headers_2["List-Unsubscribe"],
      "Email 2 should have its own List-Unsubscribe, not a stale copy from email 1"

    # Both should have List-Unsubscribe-Post
    assert_equal "List-Unsubscribe=One-Click", headers_1["List-Unsubscribe-Post"]
    assert_equal "List-Unsubscribe=One-Click", headers_2["List-Unsubscribe-Post"]
  ensure
    Resend.api_key = original_api_key
    Resend::Mailer.stubs(:new).returns(@mock_mailer)
  end

  # ─── Empty input ───────────────────────────────────────────────

  test "returns empty results for no emails" do
    results = @sender.send_batch!([], mailer_method: ->(_) { nil })

    assert_equal 0, results[:sent]
    assert_equal 0, results[:failed]
    assert_equal 0, results[:skipped]
  end

  # ─── retry_failed! class method ──────────────────────────────

  test "retry_failed! resets failed emails and re-sends" do
    @emails.each { |e| e.update!(status: "failed", failed_stage: "sending", error_message: "Previous error", retry_count: 2) }
    failed_scope = UserEmail.where(id: @emails.map(&:id), status: "failed")

    data = @emails.map.with_index { |_, i| { id: "re_retry_#{i}" } }
    # retry_failed! creates its own instance, so stub any_instance
    ResendBatchSender.any_instance.stubs(:use_resend_batch?).returns(true)
    @mock_mailer.stubs(:build_resend_params).returns({
      to: [@user.email_address], subject: "Welcome", from: "test@example.com", html: "<p>Hi</p>"
    })
    Resend::Batch.stubs(:send).returns({ data: data, errors: [] })

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    results = ResendBatchSender.retry_failed!(failed_scope,
      mailer_method: mailer
    )

    assert_equal 5, results[:sent]
    assert_equal 0, results[:failed]

    @emails.each do |email|
      email.reload
      assert_equal "sent", email.status
      assert_nil email.error_message
      assert_equal "Previous error", email.previous_error_message
      assert_equal 0, email.retry_count
    end
  end

  # ─── Email-level claim (UPDATE...RETURNING) ──────────────────

  test "claim_emails_for_sending! returns claimed IDs" do
    ids = @emails.map(&:id)
    claimed = @sender.send(:claim_emails_for_sending!, ids)

    assert_equal Set.new(ids), claimed
    @emails.each do |email|
      assert_equal "sending", email.reload.status
    end
  end

  test "claim_emails_for_sending! returns empty set for empty list" do
    claimed = @sender.send(:claim_emails_for_sending!, [])
    assert_equal Set.new, claimed
  end

  test "claim_emails_for_sending! skips emails not in approved status" do
    @emails[0].update!(status: "sent", sent_at: Time.current)
    @emails[1].update!(status: "sending")

    ids = @emails.map(&:id)
    claimed = @sender.send(:claim_emails_for_sending!, ids)

    assert_equal 3, claimed.size
    refute_includes claimed, @emails[0].id
    refute_includes claimed, @emails[1].id
  end

  test "send_batch! skips emails already claimed by another process" do
    # Pre-claim all emails (simulate another process)
    @emails.each { |e| e.update!(status: "sending") }

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    results = @sender.send_batch!(@emails, mailer_method: mailer)

    assert_equal 0, results[:sent]
    assert_equal 5, results[:skipped]
  end

  test "retry_failed! with empty scope returns zeros" do
    results = ResendBatchSender.retry_failed!(
      UserEmail.none,
      mailer_method: ->(_) { nil }
    )

    assert_equal 0, results[:sent]
    assert_equal 0, results[:failed]
    assert_equal 0, results[:skipped]
  end

  # ─── failed_stage scoping ──────────────────────────────────

  test "retry_failed! only retries emails with failed_stage sending" do
    gen_failed = @emails[0..1]
    gen_failed.each { |e| e.update!(status: "failed", failed_stage: "generation", error_message: "LLM error") }

    send_failed = @emails[2..4]
    send_failed.each { |e| e.update!(status: "failed", failed_stage: "sending", error_message: "Resend error") }

    failed_scope = UserEmail.where(id: @emails.map(&:id), status: "failed")

    data = send_failed.map.with_index { |_, i| { id: "re_stage_#{i}" } }
    ResendBatchSender.any_instance.stubs(:use_resend_batch?).returns(true)
    @mock_mailer.stubs(:build_resend_params).returns({
      to: [@user.email_address], subject: "Welcome", from: "test@example.com", html: "<p>Hi</p>"
    })
    Resend::Batch.stubs(:send).returns({ data: data, errors: [] })

    mailer = ->(email) { Mail::Message.new(to: @user.email_address, subject: email.subject) }
    results = ResendBatchSender.retry_failed!(failed_scope, mailer_method: mailer)

    assert_equal 3, results[:sent], "Only the 3 send-failed emails should be retried"
    gen_failed.each do |email|
      email.reload
      assert_equal "failed", email.status, "Generation-failed email should remain failed"
      assert_equal "generation", email.failed_stage
    end
  end

  test "retry_failed! ignores NULL failed_stage rows (legacy data)" do
    @emails.each { |e| e.update!(status: "failed", failed_stage: nil, error_message: "Legacy error") }
    failed_scope = UserEmail.where(id: @emails.map(&:id), status: "failed")

    results = ResendBatchSender.retry_failed!(failed_scope, mailer_method: ->(_) { nil })

    assert_equal 0, results[:sent], "NULL failed_stage rows should not be retried"
    @emails.each { |e| assert_equal "failed", e.reload.status }
  end

  test "retry_failed! with only generation failures returns zeros" do
    @emails.each { |e| e.update!(status: "failed", failed_stage: "generation", error_message: "LLM error") }
    failed_scope = UserEmail.where(id: @emails.map(&:id), status: "failed")

    results = ResendBatchSender.retry_failed!(failed_scope, mailer_method: ->(_) { nil })

    assert_equal 0, results[:sent]
  end

  # ─── filter_emails body guard ──────────────────────────────

  test "filter_emails rejects emails with blank body" do
    blank_email = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "approved",
      approved_at: Time.current,
      generated_subject: "Welcome",
      generated_body: nil
    )

    filtered = @sender.send(:filter_emails, [blank_email])

    assert_empty filtered, "Email with blank body should be filtered out"
    blank_email.reload
    assert_equal "failed", blank_email.status
    assert_equal "generation", blank_email.failed_stage
    assert_includes blank_email.error_message, "no email body"
  end
end
