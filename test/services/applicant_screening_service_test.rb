require "test_helper"

class ApplicantScreeningServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    # Ensure user has a membership for essay data
    @user.membership || @user.create_membership!(status: "draft")

    # Stub the LLM to return a scoring tool response
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "score_applicant",
        input: {
          affinity_score: 42,
          reasoning: "Test applicant looks reasonable",
          flags: [{ "category" => "pro_housing", "severity" => "positive", "detail" => "Pro-housing tweets" }],
          recommendation: "approve"
        }
      }]
    })
  end

  test "creates screening record if none exists" do
    assert_nil @user.applicant_screening

    service = ApplicantScreeningService.new(@user)
    service.run

    @user.reload
    assert_not_nil @user.applicant_screening
    assert_equal "completed", @user.applicant_screening.screening_status
  end

  test "sets affinity score from LLM" do
    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal 42, screening.affinity_score
    assert_equal "Test applicant looks reasonable", screening.affinity_reasoning
    assert_equal "approve", screening.recommendation
  end

  test "runs block list correlation" do
    service = ApplicantScreeningService.new(@user)
    screening = service.run

    # block_list_matches is an array (may be empty for test user)
    assert_kind_of Array, screening.block_list_matches
  end

  test "handles scoring failure gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("LLM down"))

    service = ApplicantScreeningService.new(@user)
    # Should not raise — screening completes with no score
    screening = service.run

    assert_nil screening.affinity_score
    assert_includes screening.last_error, "Scoring failed"
    assert_equal "completed", screening.screening_status
  end

  test "idempotent — reuses existing screening" do
    @user.create_applicant_screening!(screening_status: "pending")

    assert_no_difference "ApplicantScreening.count" do
      service = ApplicantScreeningService.new(@user)
      service.run
    end
  end

  test "with X social connection fetches tweets" do
    @user.social_connections.create!(
      provider: "x", uid: "12345", username: "testuser",
      verified_at: Time.current
    )

    # XApiService is already stubbed globally
    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
  end

  # ─── Profile snapshot tests ────────────────────────────────

  test "profile snapshot contains x data when X connection present" do
    @user.social_connections.create!(
      provider: "x", uid: "12345", username: "testuser",
      verified_at: Time.current
    )

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    snapshot = screening.profile_snapshot
    assert snapshot.key?("x"), "Snapshot should have 'x' key"
    assert snapshot["x"].key?("profile"), "X data should have 'profile' key"
    assert snapshot["x"].key?("tweets"), "X data should have 'tweets' key"
  end

  test "LinkedIn enrichment calls CrustData when profile_url present" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "linkedin_123",
      username: "testuser", profile_url: "https://www.linkedin.com/in/testuser",
      verified_at: Time.current
    )

    # Stub credential lookup so CrustDataService.new doesn't raise
    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")

    CrustDataService.any_instance.expects(:enrich_by_linkedin_url)
      .with("https://www.linkedin.com/in/testuser")
      .returns({ "name" => "Test User", "headline" => "Engineer" })

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert screening.profile_snapshot.key?("linkedin")
  end

  test "LinkedIn enrichment stores error when no email, URL, or display_name" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "linkedin_123",
      username: nil, profile_url: nil, display_name: nil,
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.expects(:enrich_by_email).never
    CrustDataService.any_instance.expects(:enrich_by_linkedin_url).never

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    assert screening.profile_snapshot.key?("linkedin"), "Snapshot should have linkedin key with error"
    assert_match(/All enrichment strategies failed/, screening.profile_snapshot.dig("linkedin", "error"))
  end

  # ─── ProcessingRun outcome tracking ──────────────────────

  test "records ProcessingOutcomes when processing_run provided" do
    @user.social_connections.create!(
      provider: "x", uid: "12345", username: "testuser",
      verified_at: Time.current
    )

    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    service.run

    outcomes = processing_run.outcomes.reload
    assert outcomes.any?, "Should have recorded outcomes"

    operation_types = outcomes.pluck(:operation_type)
    assert_includes operation_types, "x_api"
    assert_includes operation_types, "block_list_check"
    assert_includes operation_types, "llm_call"
  end

  test "records failure outcome for soft LinkedIn error" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      username: nil, profile_url: nil,
      verified_at: Time.current
    )

    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    screening = service.run

    # Screening still completes despite LinkedIn soft error
    assert_equal "completed", screening.screening_status

    # LinkedIn outcome is recorded as failure
    li_outcome = processing_run.outcomes.find_by(operation_type: "linkedin_enrichment")
    assert_not_nil li_outcome
    assert_not_equal "success", li_outcome.outcome
  end

  test "works without processing_run (backward compatible)" do
    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    assert_equal 42, screening.affinity_score
  end

  test "CrustData timeout falls back to OAuth data" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "linkedin_123",
      display_name: "Test User",
      profile_url: "https://www.linkedin.com/in/testuser",
      raw_data: { "user_info" => { "name" => "Test User", "email" => "test@co.com" } },
      verified_at: Time.current
    )

    # Stub credential lookup so CrustDataService.new doesn't raise
    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")

    # Both strategies timeout
    CrustDataService.any_instance.stubs(:enrich_by_email)
      .raises(Net::ReadTimeout.new("read timeout"))
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url)
      .raises(Net::ReadTimeout.new("read timeout"))

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    li = screening.profile_snapshot["linkedin"]
    assert_equal "oauth_fallback", li["enrichment_strategy"]
    assert_equal "Test User", li["name"]
    # Both CrustData strategies should show as errors with timeout details
    strategies = li["strategies_tried"]
    email_attempt = strategies.find { |s| s["strategy"] == "email" }
    url_attempt = strategies.find { |s| s["strategy"] == "profile_url" }
    assert_equal "error", email_attempt["result"]
    assert_match "ReadTimeout", email_attempt["error"]
    assert_equal "error", url_attempt["result"]
    assert_match "ReadTimeout", url_attempt["error"]
  end

  # ─── API I/O context in ProcessingOutcomes ──────────────

  test "X outcome stores API context with request and response summary" do
    @user.social_connections.create!(
      provider: "x", uid: "12345", username: "testuser",
      verified_at: Time.current
    )

    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    service.run

    x_outcome = processing_run.outcomes.find_by(operation_type: "x_api")
    assert_not_nil x_outcome
    assert_equal "success", x_outcome.outcome

    ctx = x_outcome.error_context
    assert ctx.key?("request"), "Should have request context"
    assert_equal "12345", ctx.dig("request", "user_id")
    assert_equal false, ctx.dig("request", "has_user_token")
    assert ctx.key?("response"), "Should have response context"
    assert ctx.dig("response", "tweet_count").is_a?(Integer)
    assert_equal "app_bearer", ctx.dig("response", "token_strategy")
  end

  test "LinkedIn outcome stores API context with profile_url and strategy" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      username: "testuser", profile_url: "https://www.linkedin.com/in/testuser",
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url)
      .returns({ "name" => "Test User", "headline" => "Engineer", "location" => "SF" })

    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    service.run

    li_outcome = processing_run.outcomes.find_by(operation_type: "linkedin_enrichment")
    assert_not_nil li_outcome
    assert_equal "success", li_outcome.outcome

    ctx = li_outcome.error_context
    assert_equal "https://www.linkedin.com/in/testuser", ctx.dig("request", "profile_url")
    assert_equal "Test User", ctx.dig("response", "name")
    assert_equal "Engineer", ctx.dig("response", "headline")
    # Cascade strategy tracking
    assert_equal "profile_url", ctx["enrichment_strategy"]
    strategies = ctx["strategies_tried"]
    assert_equal 1, strategies.size
    assert_equal "profile_url", strategies[0]["strategy"]
    assert_equal "success", strategies[0]["result"]
  end

  test "LinkedIn outcome stores context even on soft error" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      username: nil, profile_url: nil, display_name: nil,
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")

    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    service.run

    li_outcome = processing_run.outcomes.find_by(operation_type: "linkedin_enrichment")
    assert_not_nil li_outcome
    assert_not_equal "success", li_outcome.outcome

    # Context should show the nil profile_url and empty strategies
    ctx = li_outcome.error_context
    assert ctx.key?("request"), "Should have request context even on error"
    assert_nil ctx.dig("request", "profile_url")
  end

  test "scoring failure records outcome in ProcessingRun" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("LLM down"))

    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    screening = service.run

    assert_equal "completed", screening.screening_status

    llm_outcome = processing_run.outcomes.find_by(operation_type: "llm_call")
    assert_not_nil llm_outcome, "Scoring failure should be recorded as ProcessingOutcome"
    assert_not_equal "success", llm_outcome.outcome
  end

  test "X tweet fetch error recorded in context but screening succeeds" do
    @user.social_connections.create!(
      provider: "x", uid: "12345", username: "testuser",
      verified_at: Time.current
    )

    # Profile lookup succeeds but tweet fetch fails
    XApiService.any_instance.stubs(:lookup_users_by_ids).returns([{ "name" => "Test", "username" => "testuser" }])
    XApiService.any_instance.stubs(:fetch_user_tweets).raises(XApiService::ApiError.new("Rate limited"))

    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    screening = service.run

    assert_equal "completed", screening.screening_status

    x_outcome = processing_run.outcomes.find_by(operation_type: "x_api")
    assert_not_nil x_outcome
    assert_equal "success", x_outcome.outcome  # Profile succeeded, tweets partial failure

    ctx = x_outcome.error_context
    assert_equal "Rate limited", ctx.dig("response", "tweet_fetch_error")
    assert_equal 0, ctx.dig("response", "tweet_count")
  end

  # ─── Cascading LinkedIn enrichment ───────────────────────

  test "cascade tries email first when available" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://linkedin.com/redirect/abc",
      raw_data: { "user_info" => { "email" => "test@company.com" } },
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.expects(:enrich_by_email)
      .with("test@company.com")
      .returns({ "name" => "Test User", "headline" => "Engineer" })
    CrustDataService.any_instance.expects(:enrich_by_linkedin_url).never

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    li = screening.profile_snapshot["linkedin"]
    assert_equal "email", li["enrichment_strategy"]
    assert_equal 1, li["strategies_tried"].size
    assert_equal "email", li["strategies_tried"][0]["strategy"]
    assert_equal "success", li["strategies_tried"][0]["result"]
    assert_equal "test@company.com", li["strategies_tried"][0]["input"]
  end

  test "cascade falls back to URL when email returns nil" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://linkedin.com/redirect/abc",
      raw_data: { "user_info" => { "email" => "test@gmail.com" } },
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.stubs(:enrich_by_email).returns(nil)
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url)
      .returns({ "name" => "Test User", "headline" => "Engineer" })

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    li = screening.profile_snapshot["linkedin"]
    assert_equal "profile_url", li["enrichment_strategy"]
    assert_equal 2, li["strategies_tried"].size
    assert_equal "email", li["strategies_tried"][0]["strategy"]
    assert_equal "no_match", li["strategies_tried"][0]["result"]
    assert_equal "profile_url", li["strategies_tried"][1]["strategy"]
    assert_equal "success", li["strategies_tried"][1]["result"]
  end

  test "cascade falls back to URL when email raises error" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://linkedin.com/redirect/abc",
      raw_data: { "user_info" => { "email" => "test@gmail.com" } },
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.stubs(:enrich_by_email)
      .raises(CrustDataService::Error.new("not found"))
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url)
      .returns({ "name" => "Test User", "headline" => "Engineer" })

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    li = screening.profile_snapshot["linkedin"]
    assert_equal "profile_url", li["enrichment_strategy"]
    assert_equal 2, li["strategies_tried"].size
    assert_equal "email", li["strategies_tried"][0]["strategy"]
    assert_equal "error", li["strategies_tried"][0]["result"]
    assert_match "not found", li["strategies_tried"][0]["error"]
    assert_equal "profile_url", li["strategies_tried"][1]["strategy"]
    assert_equal "success", li["strategies_tried"][1]["result"]
  end

  test "cascade falls back to OAuth data when CrustData has no match" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://linkedin.com/redirect/abc",
      raw_data: {
        "user_info" => { "name" => "Test User", "email" => "test@gmail.com" },
        "basic_profile" => { "basicInfo" => { "headline" => { "localized" => { "en_US" => "CEO at TestCo" } } } }
      },
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.stubs(:enrich_by_email).returns(nil)
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url).returns(nil)

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    li = screening.profile_snapshot["linkedin"]
    assert_equal "oauth_fallback", li["enrichment_strategy"]
    strategies = li["strategies_tried"]
    assert_equal 3, strategies.size
    assert_equal "email", strategies[0]["strategy"]
    assert_equal "no_match", strategies[0]["result"]
    assert_equal "profile_url", strategies[1]["strategy"]
    assert_equal "no_match", strategies[1]["result"]
    assert_equal "oauth_fallback", strategies[2]["strategy"]
    assert_equal "success", strategies[2]["result"]
    assert_equal "Test User", li["name"]
    assert_equal "CEO at TestCo", li["headline"]
    assert_equal "test@gmail.com", li["email"]
  end

  test "cascade returns error when all strategies exhausted and no OAuth data" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: nil,
      profile_url: nil,
      raw_data: nil,
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    li = screening.profile_snapshot["linkedin"]
    assert_match(/All enrichment strategies failed/, li["error"])
  end

  test "cascade records enrichment_strategy and strategies_tried on success" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: nil,
      raw_data: { "user_info" => { "email" => "test@company.com" } },
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.stubs(:enrich_by_email)
      .returns({ "name" => "Test User", "headline" => "Engineer" })

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    li = screening.profile_snapshot["linkedin"]
    assert_equal "email", li["enrichment_strategy"]
    assert_equal 1, li["strategies_tried"].size
    assert_equal "email", li["strategies_tried"][0]["strategy"]
    assert_equal "success", li["strategies_tried"][0]["result"]
    assert_equal "test@company.com", li["strategies_tried"][0]["input"]
    assert_equal "Test User", li["name"]
  end

  test "cascade skips email step when email nil" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      profile_url: "https://linkedin.com/redirect/abc",
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.expects(:enrich_by_email).never
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url)
      .returns({ "name" => "Test User" })

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "profile_url", screening.profile_snapshot.dig("linkedin", "enrichment_strategy")
  end

  test "cascade skips URL step when profile_url nil" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: nil,
      raw_data: { "user_info" => { "email" => "test@company.com" } },
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.expects(:enrich_by_linkedin_url).never
    CrustDataService.any_instance.stubs(:enrich_by_email)
      .returns({ "name" => "Test User" })

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "email", screening.profile_snapshot.dig("linkedin", "enrichment_strategy")
  end

  test "cascade telemetry context includes strategies_tried on fallback" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://linkedin.com/redirect/abc",
      raw_data: { "user_info" => { "email" => "test@gmail.com" } },
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.stubs(:enrich_by_email).returns(nil)
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url)
      .returns({ "name" => "Test User", "headline" => "Engineer" })

    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    service.run

    li_outcome = processing_run.outcomes.find_by(operation_type: "linkedin_enrichment")
    ctx = li_outcome.error_context
    assert_equal "profile_url", ctx["enrichment_strategy"]
    strategies = ctx["strategies_tried"]
    assert_equal 2, strategies.size
    assert_equal "email", strategies[0]["strategy"]
    assert_equal "no_match", strategies[0]["result"]
    assert_equal "profile_url", strategies[1]["strategy"]
    assert_equal "success", strategies[1]["result"]
  end

  test "cascade CrustData not configured falls back to OAuth data" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://linkedin.com/redirect/abc",
      raw_data: { "user_info" => { "name" => "Test User", "email" => "test@company.com" } },
      verified_at: Time.current
    )

    # Don't stub credentials — CrustDataService.new will raise
    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns(nil)

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    li = screening.profile_snapshot["linkedin"]
    assert_equal "oauth_fallback", li["enrichment_strategy"]
    assert_equal "Test User", li["name"]
    crustdata_attempt = li["strategies_tried"].find { |s| s["strategy"] == "crustdata_init" }
    assert_not_nil crustdata_attempt, "Should record CrustData init failure"
    assert_equal "error", crustdata_attempt["result"]
  end

  # ─── LinkedIn redirect URL resolution ────────────────────

  test "resolves redirect URL and saves canonical profile_url" do
    conn = @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://www.linkedin.com/profile-thirdparty-redirect/AgEXB123",
      raw_data: { "user_info" => { "email" => "test@co.com" } },
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.stubs(:enrich_by_email).returns(nil)
    # Unstub resolve_linkedin_redirect and mock the HTTP response
    ApplicantScreeningService.any_instance.unstub(:resolve_linkedin_redirect)
    ApplicantScreeningService.any_instance.stubs(:resolve_linkedin_redirect)
      .with("https://www.linkedin.com/profile-thirdparty-redirect/AgEXB123")
      .returns("https://www.linkedin.com/in/testuser")
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url)
      .with("https://www.linkedin.com/in/testuser")
      .returns({ "name" => "Test User", "headline" => "Engineer" })

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    li = screening.profile_snapshot["linkedin"]
    assert_equal "profile_url", li["enrichment_strategy"]
    # Resolved URL should be used and saved
    url_attempt = li["strategies_tried"].find { |s| s["strategy"] == "profile_url" }
    assert_equal "https://www.linkedin.com/in/testuser", url_attempt["input"]
    assert_equal "success", url_attempt["result"]
    # Connection should be updated with resolved URL
    assert_equal "https://www.linkedin.com/in/testuser", conn.reload.profile_url
  end

  test "redirect resolution failure still tries original URL" do
    conn = @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://www.linkedin.com/profile-thirdparty-redirect/AgEXB123",
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    ApplicantScreeningService.any_instance.unstub(:resolve_linkedin_redirect)
    ApplicantScreeningService.any_instance.stubs(:resolve_linkedin_redirect).returns(nil)
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url)
      .with("https://www.linkedin.com/profile-thirdparty-redirect/AgEXB123")
      .returns(nil)

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    li = screening.profile_snapshot["linkedin"]
    # Should still try the original URL
    url_attempt = li["strategies_tried"].find { |s| s["strategy"] == "profile_url" }
    assert_equal "https://www.linkedin.com/profile-thirdparty-redirect/AgEXB123", url_attempt["input"]
    # Original URL not overwritten
    assert_equal "https://www.linkedin.com/profile-thirdparty-redirect/AgEXB123", conn.reload.profile_url
  end

  test "non-redirect profile URL skips resolution" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://www.linkedin.com/in/testuser",
      verified_at: Time.current
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    ApplicantScreeningService.any_instance.expects(:resolve_linkedin_redirect).never
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url)
      .returns({ "name" => "Test User" })

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "profile_url", screening.profile_snapshot.dig("linkedin", "enrichment_strategy")
  end

  # ─── CrustData preservation across disconnect/reconnect ──

  test "merges previous CrustData when new enrichment falls back to OAuth" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://www.linkedin.com/in/testuser",
      raw_data: { "user_info" => { "name" => "Test User", "email" => "test@co.com" } },
      verified_at: Time.current
    )

    # Simulate archived CrustData from previous connection (set by clear_screening_snapshot)
    screening = @user.create_applicant_screening!(
      screening_status: "pending",
      profile_snapshot: {
        "linkedin_previous" => {
          "name" => "Test User",
          "headline" => "CEO at BigCo",
          "current_employers" => [{ "employer_name" => "BigCo", "employee_title" => "CEO" }],
          "education_background" => [{ "institute_name" => "Stanford" }],
          "skills" => ["Ruby", "Rails"],
          "enrichment_strategy" => "profile_url",
          "strategies_tried" => [{ "strategy" => "profile_url", "result" => "success" }]
        }
      }
    )

    # CrustData fails this time, falls back to OAuth
    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.stubs(:enrich_by_email).returns(nil)
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url).returns(nil)

    service = ApplicantScreeningService.new(@user)
    service.run

    screening.reload
    li = screening.profile_snapshot["linkedin"]

    # Should merge previous CrustData into the OAuth fallback
    assert_equal "merged_previous_crustdata", li["enrichment_strategy"]
    assert_equal "Test User", li["name"]
    assert_equal "CEO at BigCo", li["headline"]
    assert_equal [{ "employer_name" => "BigCo", "employee_title" => "CEO" }], li["current_employers"]
    assert_equal [{ "institute_name" => "Stanford" }], li["education_background"]
    assert_equal ["Ruby", "Rails"], li["skills"]
  end

  test "does not merge previous data when new CrustData enrichment succeeds" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      display_name: "Test User",
      profile_url: "https://www.linkedin.com/in/testuser",
      raw_data: { "user_info" => { "name" => "Test User", "email" => "test@co.com" } },
      verified_at: Time.current
    )

    screening = @user.create_applicant_screening!(
      screening_status: "pending",
      profile_snapshot: {
        "linkedin_previous" => {
          "name" => "Old Name",
          "headline" => "Old Headline",
          "enrichment_strategy" => "email"
        }
      }
    )

    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
    CrustDataService.any_instance.stubs(:enrich_by_email)
      .returns({ "name" => "Fresh Name", "headline" => "Fresh Headline" })

    service = ApplicantScreeningService.new(@user)
    service.run

    screening.reload
    li = screening.profile_snapshot["linkedin"]

    # Should use fresh CrustData, NOT merged
    assert_equal "email", li["enrichment_strategy"]
    assert_equal "Fresh Name", li["name"]
    assert_equal "Fresh Headline", li["headline"]
  end

  # ─── User OAuth token for X screening ────────────────────

  test "uses user OAuth token when connection has valid token" do
    @user.social_connections.create!(
      provider: "x", uid: "12345", username: "testuser",
      access_token: "user_oauth_token", refresh_token: "refresh",
      token_expires_at: 2.hours.from_now,
      verified_at: Time.current
    )

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    snapshot = screening.profile_snapshot
    assert_equal "user_oauth", snapshot.dig("x", "token_strategy")
  end

  test "falls back to app bearer when connection has no token" do
    @user.social_connections.create!(
      provider: "x", uid: "12345", username: "testuser",
      verified_at: Time.current
    )

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    snapshot = screening.profile_snapshot
    assert_equal "app_bearer", snapshot.dig("x", "token_strategy")
  end

  test "falls back to app bearer when token expired and refresh fails" do
    @user.social_connections.create!(
      provider: "x", uid: "12345", username: "testuser",
      access_token: "old_token", refresh_token: "bad_refresh",
      token_expires_at: 1.minute.ago,
      verified_at: Time.current
    )

    # Stub refresh to fail
    mock_response = mock("response")
    mock_response.stubs(:is_a?).with(Net::HTTPSuccess).returns(false)
    mock_response.stubs(:body).returns({ "error" => "invalid_grant" }.to_json)
    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    snapshot = screening.profile_snapshot
    assert_equal "app_bearer", snapshot.dig("x", "token_strategy")
  end

  test "falls back to app bearer when user token API call raises" do
    @user.social_connections.create!(
      provider: "x", uid: "12345", username: "testuser",
      access_token: "user_token", refresh_token: "refresh",
      token_expires_at: 2.hours.from_now,
      verified_at: Time.current
    )

    # First XApiService instance (user token) raises, second (app bearer) works
    XApiService.any_instance.unstub(:lookup_users_by_ids)
    XApiService.any_instance.unstub(:fetch_user_tweets)

    user_api = mock("user_api")
    user_api.stubs(:lookup_users_by_ids).raises(XApiService::ApiError.new("Unauthorized"))

    app_api = mock("app_api")
    app_api.stubs(:lookup_users_by_ids).returns([])
    app_api.stubs(:fetch_user_tweets).returns([])

    seq = sequence("api_calls")
    XApiService.expects(:new).with(bearer_token: "user_token").in_sequence(seq).returns(user_api)
    XApiService.expects(:new).with.in_sequence(seq).returns(app_api)

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    snapshot = screening.profile_snapshot
    assert_equal "app_bearer", snapshot.dig("x", "token_strategy")
  end

  # ─── Soft-delete: screening ignores disconnected ─────────

  test "screening ignores disconnected X connection" do
    @user.social_connections.create!(
      provider: "x", uid: "12345", username: "testuser",
      verified_at: Time.current, disconnected_at: 1.day.ago
    )

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    refute screening.profile_snapshot&.key?("x"), "Should not fetch X data for disconnected connection"
  end

  test "screening ignores disconnected LinkedIn connection" do
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123",
      username: "testuser", profile_url: "https://www.linkedin.com/in/testuser",
      verified_at: Time.current, disconnected_at: 1.day.ago
    )

    CrustDataService.any_instance.expects(:enrich_by_linkedin_url).never

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
    refute screening.profile_snapshot&.key?("linkedin"), "Should not fetch LinkedIn data for disconnected connection"
  end

  test "screening uses active connection when disconnected also exists" do
    # Disconnected old connection
    @user.social_connections.create!(
      provider: "x", uid: "old_uid", username: "old_user",
      verified_at: 1.week.ago, disconnected_at: 1.day.ago
    )
    # Active current connection
    @user.social_connections.create!(
      provider: "x", uid: "current_uid", username: "current_user",
      verified_at: Time.current
    )

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert screening.profile_snapshot.key?("x"), "Should fetch X data from active connection"
  end

  # ─── Rescore (scoring-only re-run) ──────────────────────

  test "rescore! re-runs scoring and sets completed status" do
    screening = @user.create_applicant_screening!(screening_status: "completed", screened_at: 1.day.ago)

    service = ApplicantScreeningService.new(@user)
    result = service.rescore!

    assert_equal "completed", result.screening_status
    assert_equal 42, result.affinity_score
    assert_equal "Test applicant looks reasonable", result.affinity_reasoning
    # screened_at should be updated to now
    assert result.screened_at > 1.minute.ago
  end

  test "rescore! sets failed status when scorer errors" do
    screening = @user.create_applicant_screening!(screening_status: "completed", screened_at: 1.day.ago)
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("LLM down"))

    service = ApplicantScreeningService.new(@user)
    result = service.rescore!

    assert_equal "failed", result.screening_status
    assert_match "Scoring failed", result.last_error
  end

  # ─── Stage 4: Channel assignment ─────────────────────────

  test "assigns channels after scoring" do
    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
  end

  test "channel assignment failure does not block screening" do
    ApplicantChannelAssigner.any_instance.stubs(:assign!).raises(StandardError, "LLM exploded")

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
  end

  test "records channel_assignment outcome in ProcessingRun" do
    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    service.run

    operation_types = processing_run.outcomes.reload.pluck(:operation_type)
    assert_includes operation_types, "channel_assignment"
  end

  test "correlate_block_list ignores disconnected X connection" do
    @user.social_connections.create!(
      provider: "x", uid: "bad_uid", username: "baduser",
      verified_at: Time.current, disconnected_at: 1.day.ago
    )

    service = ApplicantScreeningService.new(@user)
    service.run

    @user.reload
    assert_nil @user.x_handle, "Should not set x_handle from disconnected connection"
  end

  # ─── Stage 5: Application memory extraction ────────────

  test "extracts application memories during screening" do
    mock_memories = [UserMemory.new(memory_type: "fact", category: "personal", content: "test")]
    ApplicationMemoryExtractor.any_instance.stubs(:extract!).returns(mock_memories)

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
  end

  test "memory extraction failure does not block screening" do
    ApplicationMemoryExtractor.any_instance.stubs(:extract!).raises(StandardError, "Haiku down")

    service = ApplicantScreeningService.new(@user)
    screening = service.run

    assert_equal "completed", screening.screening_status
  end

  test "records memory_extraction outcome in ProcessingRun" do
    ApplicationMemoryExtractor.any_instance.stubs(:extract!).returns([])

    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    service.run

    operation_types = processing_run.outcomes.reload.pluck(:operation_type)
    assert_includes operation_types, "memory_extraction"
  end

  test "memory extraction failure records failure outcome in ProcessingRun" do
    ApplicationMemoryExtractor.any_instance.stubs(:extract!).raises(StandardError, "Haiku down")

    processing_run = ProcessingRun.create!(
      job_id: "test-#{SecureRandom.hex(4)}",
      job_type: "ApplicantScreeningJob",
      user: @user,
      status: "running",
      started_at: Time.current
    )

    service = ApplicantScreeningService.new(@user, processing_run: processing_run)
    service.run

    mem_outcome = processing_run.outcomes.find_by(operation_type: "memory_extraction")
    assert_not_nil mem_outcome
    assert_not_equal "success", mem_outcome.outcome
  end

  # ─── Block list / identity block → affinity 0 short-circuit ────

  test "X block list match short-circuits affinity to 0 without LLM call" do
    # Pre-populate block_list_matches as correlate_block_list would
    screening = @user.applicant_screening || @user.create_applicant_screening!(screening_status: "pending")
    screening.update!(block_list_matches: [
      { "match_type" => "username", "confidence" => "high", "username" => "badactor",
        "display_name" => "Bad Actor", "blocked" => true, "muted" => false }
    ])

    # LLM should NOT be called — unstub to prove it
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).never

    service = ApplicantScreeningService.new(@user)
    service.send(:score_affinity)

    screening.reload
    assert_equal 0, screening.affinity_score
    assert_includes screening.affinity_reasoning, "X block/mute list match"
    assert_includes screening.affinity_reasoning, "admin review required"
    assert_equal [{ "score" => 0, "previous_score" => nil, "delta" => nil,
                    "scored_at" => screening.score_history.first["scored_at"],
                    "trigger" => "block_list_match" }],
                 screening.score_history
  end

  test "identity block match short-circuits affinity to 0 without LLM call" do
    IdentityBlock.bust_cache!
    IdentityBlock.create!(value: "badguy@evil.com", block_type: :email_block,
      blocked_by: users(:admin_user), reason: "Known bad")

    screening = @user.applicant_screening || @user.create_applicant_screening!(screening_status: "pending")
    screening.update!(identity_block_matches: [
      { "id" => 999, "value" => "badguy@evil.com", "block_type" => "email_block", "reason" => "Known bad" }
    ])

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).never

    service = ApplicantScreeningService.new(@user)
    service.send(:score_affinity)

    screening.reload
    assert_equal 0, screening.affinity_score
    assert_includes screening.affinity_reasoning, "Identity block match"
    assert_includes screening.affinity_reasoning, "email_block: badguy@evil.com"
  end

  test "no block matches proceeds to normal LLM scoring" do
    screening = @user.applicant_screening || @user.create_applicant_screening!(screening_status: "pending")
    screening.update!(block_list_matches: [], identity_block_matches: [])

    service = ApplicantScreeningService.new(@user)
    service.send(:score_affinity)

    screening.reload
    assert_equal 42, screening.affinity_score, "Should use LLM score when no blocks"
  end

  test "correlate_block_list stores identity block matches" do
    IdentityBlock.bust_cache!
    IdentityBlock.create!(value: @user.email_address, block_type: :email_block,
      blocked_by: users(:admin_user), reason: "Test block")

    service = ApplicantScreeningService.new(@user)
    service.send(:correlate_block_list)

    screening = @user.applicant_screening.reload
    assert_not_empty screening.identity_block_matches, "Should have identity block matches"
    assert_equal @user.email_address, screening.identity_block_matches.first["value"]
  end

  test "rescore re-runs correlate_block_list before scoring" do
    IdentityBlock.bust_cache!

    service = ApplicantScreeningService.new(@user)
    service.run # Initial run with no blocks — normal score

    screening = @user.applicant_screening.reload
    assert_equal 42, screening.affinity_score

    # Now add an identity block and rescore
    IdentityBlock.create!(value: @user.email_address, block_type: :email_block,
      blocked_by: users(:admin_user), reason: "Late block")
    IdentityBlock.bust_cache!

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).never

    service.rescore!

    screening.reload
    assert_equal 0, screening.affinity_score, "Rescore should pick up new identity block"
  end
end
