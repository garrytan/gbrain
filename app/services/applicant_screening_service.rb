class ApplicantScreeningService
  class Error < StandardError; end

  def initialize(user, processing_run: nil)
    @user = user
    @processing_run = processing_run
    @screening = user.applicant_screening || user.create_applicant_screening!(screening_status: "pending")
  end

  # Pipeline (all steps tracked via track_step when processing_run present):
  #
  #   scrape_social_media ──► correlate_block_list ──► score_affinity
  #         │                       │                      │
  #     (X + LinkedIn)        (BlockListMatcher       (short-circuit if
  #         │                  + IdentityBlock)        matches → score=0,
  #         ▼                       │                  else Haiku LLM)
  #   assign_channels ──────► extract_application_memories
  #     (non-fatal)                (non-fatal)
  #
  # After pipeline: mark completed, notify admin, queue welcome email
  def run
    Rails.logger.info("[ApplicantScreeningService] Starting screening for user ##{@user.id}")

    scrape_social_media
    correlate_block_list
    score_affinity
    assign_channels
    extract_application_memories

    @screening.reload
    @screening.update!(
      screening_status: "completed",
      screened_at: Time.current
    )

    AdminMailer.new_applicant_screened(@user).deliver_later

    # Queue welcome email generation for non-negative v1 applicants.
    # v2 (conversational onboarding) gets outreach emails instead, triggered by
    # Membership#auto_generate_first_outreach after_commit callback.
    membership = @user.membership
    if !membership&.v2? && @screening.affinity_score && @screening.affinity_score >= 0
      UserEmail.create!(user: @user, email_type: "welcome", status: "generating")
      WelcomeEmailGenerationJob.perform_later(@user.id)
    end

    Rails.logger.info("[ApplicantScreeningService] Completed for user ##{@user.id}, score: #{@screening.affinity_score}")
    @screening
  rescue => e
    Rails.logger.error("[ApplicantScreeningService] Failed for user ##{@user.id}: #{e.class} - #{e.message}")
    @screening.update!(
      screening_status: "failed",
      last_error: "#{e.class}: #{e.message}"
    )
    raise
  end

  # Re-run scoring only (re-checks block lists, keeps existing social data).
  # Handles status lifecycle: scoring → completed/failed.
  def rescore!
    Rails.logger.info("[ApplicantScreeningService] Rescoring user ##{@user.id}")
    correlate_block_list
    result = score_affinity
    if result.is_a?(Hash) && result["error"]
      @screening.update!(screening_status: "failed", last_error: result["error"])
    else
      @screening.update!(screening_status: "completed", screened_at: Time.current)
    end
    @screening.reload
  rescue => e
    Rails.logger.error("[ApplicantScreeningService] Rescore failed for user ##{@user.id}: #{e.class} - #{e.message}")
    @screening.update!(screening_status: "failed", last_error: "Rescore failed: #{e.message}")
    raise
  end

  private

  # Record a step outcome on the processing run.
  # If the block returns { "error" => msg }, records a failure but does NOT raise
  # (preserves the service's non-fatal error handling pattern).
  # If the block raises, records failure and re-raises.
  # No-ops if @processing_run is nil (backward compatible).
  # context: hash of API request/response data for observability.
  def track_step(operation_type, context: {})
    return yield unless @processing_run

    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    begin
      result = yield
      duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)

      if result.is_a?(Hash) && result.key?("error")
        error = StandardError.new(result["error"])
        ProcessingOutcome.record_failure(
          processing_run: @processing_run,
          operation_type: operation_type.to_s,
          error: error,
          duration_ms: duration_ms,
          error_context: context
        )
      else
        ProcessingOutcome.record_success(
          processing_run: @processing_run,
          operation_type: operation_type.to_s,
          duration_ms: duration_ms,
          error_context: context
        )
      end

      result
    rescue => e
      duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)
      ProcessingOutcome.record_failure(
        processing_run: @processing_run,
        operation_type: operation_type.to_s,
        error: e,
        duration_ms: duration_ms,
        error_context: context
      )
      raise
    end
  end

  def scrape_social_media
    @screening.update!(screening_status: "scraping")
    snapshot = @screening.profile_snapshot || {}

    # X/Twitter: fetch tweets if user has active X connection
    x_connection = @user.social_connections.active.x.first
    if x_connection && snapshot["x"].blank?
      snapshot["x"] = fetch_x_data_tracked(x_connection)
    end

    # LinkedIn: enrich if user has active LinkedIn connection
    linkedin_connection = @user.social_connections.active.linkedin.first
    if linkedin_connection && snapshot["linkedin"].blank?
      new_data = fetch_linkedin_data_tracked(linkedin_connection)

      # If we have archived CrustData from a previous connection, and the new enrichment
      # returned less data (e.g. OAuth fallback only), preserve the CrustData fields
      previous = snapshot["linkedin_previous"]
      if previous.present? && new_data.is_a?(Hash) && !new_data.key?("error")
        previous_strategy = previous["enrichment_strategy"]
        new_strategy = new_data["enrichment_strategy"]

        # Previous had CrustData, new is just OAuth fallback — merge CrustData fields
        if previous_strategy.in?(%w[email profile_url]) && new_strategy == "oauth_fallback"
          Rails.logger.info("[ApplicantScreeningService] Merging previous CrustData enrichment into OAuth fallback")
          # Keep the richer CrustData data, overlay with fresh OAuth basics
          new_data = previous.except("strategies_tried", "enrichment_strategy").merge(new_data)
          new_data["enrichment_strategy"] = "merged_previous_crustdata"
        end
      end

      snapshot["linkedin"] = new_data
    end

    @screening.update!(profile_snapshot: snapshot)
  end

  def fetch_x_data_tracked(connection)
    has_user_token = connection.access_token.present?
    context = { request: { user_id: connection.uid, max_results: 100, has_user_token: has_user_token } }

    track_step(:x_api, context: context) do
      data = fetch_x_data(connection)

      # Enrich context with response summary
      context[:response] = {
        profile_name: data.dig("profile", "name"),
        profile_username: data.dig("profile", "username"),
        tweet_count: data["tweets"]&.size || 0,
        tweet_fetch_error: data["tweet_fetch_error"],
        token_strategy: data["token_strategy"]
      }.compact

      data.except("tweet_fetch_error")
    end
  end

  def fetch_x_data(connection)
    data = { "profile" => nil, "tweets" => [] }
    return data if connection.uid.blank?

    # Try user OAuth token first (can read protected accounts), fall back to app bearer
    user_token = connection.fresh_access_token!
    if user_token
      begin
        x_api = XApiService.new(bearer_token: user_token)
        data.merge!(fetch_x_profile_and_tweets(x_api, connection.uid))
        data["token_strategy"] = "user_oauth"
        return data
      rescue XApiService::ApiError => e
        Rails.logger.warn("[ApplicantScreeningService] User token X API failed, falling back to app bearer: #{e.message}")
      end
    end

    # Fallback: app-level bearer token
    x_api = XApiService.new
    data.merge!(fetch_x_profile_and_tweets(x_api, connection.uid))
    data["token_strategy"] = "app_bearer"
    data
  rescue XApiService::ApiError => e
    Rails.logger.warn("[ApplicantScreeningService] X API error: #{e.message}")
    { "error" => e.message }
  end

  def fetch_x_profile_and_tweets(x_api, uid)
    data = { "profile" => nil, "tweets" => [] }

    users = x_api.lookup_users_by_ids([uid])
    data["profile"] = users.first if users.any?

    begin
      tweets = x_api.fetch_user_tweets(user_id: uid, max_results: 100)
      data["tweets"] = tweets.map { |t| { "id" => t["id"], "text" => x_api.full_text(t), "created_at" => t["created_at"] } }
    rescue XApiService::ApiError => e
      Rails.logger.warn("[ApplicantScreeningService] X tweet fetch failed: #{e.message}")
      data["tweet_fetch_error"] = e.message
    end

    data
  end

  def fetch_linkedin_data_tracked(connection)
    context = { request: { profile_url: connection.profile_url, email: connection.raw_data&.dig("user_info", "email") } }

    track_step(:linkedin_enrichment, context: context) do
      data = fetch_linkedin_data(connection)

      # Enrich context with response/strategy info
      if data.is_a?(Hash)
        context[:enrichment_strategy] = data["enrichment_strategy"]
        context[:strategies_tried] = data["strategies_tried"]
        unless data.key?("error")
          context[:response] = {
            name: data["name"],
            headline: data["headline"],
            location: data["location"]
          }.compact
        end
      end

      data
    end
  end

  # Cascading LinkedIn enrichment via CrustData, with OAuth data fallback
  #
  # fetch_linkedin_data(connection)
  #     │
  #     ├── service = CrustDataService.new
  #     │   └── raises? ──► fall through to OAuth fallback
  #     │
  #     ├── 1. Try EMAIL (best signal, uses business_email param)
  #     │   ├── nil? → skip
  #     │   └── try_enrichment → Hash=SUCCESS / nil=fall through / error=fall through
  #     │
  #     ├── 2. Try PROFILE URL (redirect URL from OAuth, often rejected)
  #     │   ├── nil? → skip
  #     │   └── try_enrichment → Hash=SUCCESS / nil=fall through / error=fall through
  #     │
  #     └── 3. FALLBACK: use OAuth data directly (name, email, headline from connection)
  #
  def fetch_linkedin_data(connection)
    strategies_tried = []

    # Try CrustData enrichment first
    begin
      service = CrustDataService.new

      # 1. Email (best signal — CrustData uses "business_email" param)
      email = connection.raw_data&.dig("user_info", "email")
      if email.present?
        result, error = try_enrichment { service.enrich_by_email(email) }
        attempt = { "strategy" => "email", "input" => email, "result" => result ? "success" : (error ? "error" : "no_match") }
        attempt["error"] = error if error
        strategies_tried << attempt
        return result.merge("enrichment_strategy" => "email", "strategies_tried" => strategies_tried) if result
      end

      # 2. Profile URL — resolve redirect URLs first, then try CrustData
      if connection.profile_url.present?
        url = connection.profile_url
        # LinkedIn OAuth gives redirect URLs like /profile-thirdparty-redirect/...
        # Resolve them to canonical /in/username URLs that CrustData accepts
        if url.include?("profile-thirdparty-redirect")
          resolved = resolve_linkedin_redirect(url)
          if resolved
            Rails.logger.info("[ApplicantScreeningService] Resolved LinkedIn redirect: #{url} → #{resolved}")
            connection.update_column(:profile_url, resolved)
            url = resolved
          end
        end

        result, error = try_enrichment { service.enrich_by_linkedin_url(url) }
        attempt = { "strategy" => "profile_url", "input" => url, "result" => result ? "success" : (error ? "error" : "no_match") }
        attempt["error"] = error if error
        strategies_tried << attempt
        return result.merge("enrichment_strategy" => "profile_url", "strategies_tried" => strategies_tried) if result
      end
    rescue => e
      Rails.logger.warn("[ApplicantScreeningService] CrustData not configured: #{e.message}")
      strategies_tried << { "strategy" => "crustdata_init", "result" => "error", "error" => e.message }
    end

    # 3. Fallback: use the data LinkedIn OAuth already gave us
    oauth_data = linkedin_oauth_fallback(connection)
    if oauth_data
      strategies_tried << { "strategy" => "oauth_fallback", "result" => "success" }
      return oauth_data.merge("enrichment_strategy" => "oauth_fallback", "strategies_tried" => strategies_tried)
    end

    strategies_tried << { "strategy" => "oauth_fallback", "result" => "no_data" }
    { "error" => "All enrichment strategies failed", "strategies_tried" => strategies_tried }
  end

  # Follow LinkedIn redirect URL to get canonical profile URL (e.g. /in/username)
  # LinkedIn returns 302 redirect from /profile-thirdparty-redirect/... URLs
  def resolve_linkedin_redirect(url)
    uri = URI(url)
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 5
    http.read_timeout = 10

    request = Net::HTTP::Get.new(uri)
    response = http.request(request)

    if response.is_a?(Net::HTTPRedirection)
      location = response["location"]
      return location if location&.include?("/in/")
    end

    # Some redirects return 200 with the final URL in the effective URL
    # curl -L follows and gives us the effective URL
    if response.is_a?(Net::HTTPSuccess) && response["location"]&.include?("/in/")
      return response["location"]
    end

    nil
  rescue => e
    Rails.logger.warn("[ApplicantScreeningService] LinkedIn redirect resolution failed: #{e.message}")
    nil
  end

  def try_enrichment
    result = yield
    [result, nil]
  rescue CrustDataService::Error, CrustDataService::RateLimitError, Net::ReadTimeout, Net::OpenTimeout => e
    Rails.logger.warn("[ApplicantScreeningService] Enrichment attempt failed: #{e.class} #{e.message}")
    [nil, "#{e.class}: #{e.message}"]
  end

  # Build a profile hash from LinkedIn OAuth data we already have
  def linkedin_oauth_fallback(connection)
    raw = connection.raw_data
    return nil if raw.blank?

    name = raw.dig("user_info", "name") || connection.display_name
    return nil if name.blank?

    # Extract headline from localized basic_profile structure
    headline_raw = raw.dig("basic_profile", "basicInfo", "headline")
    headline = headline_raw.is_a?(Hash) ? headline_raw.dig("localized", "en_US") : headline_raw

    {
      "name" => name,
      "headline" => headline,
      "email" => raw.dig("user_info", "email"),
      "picture" => raw.dig("user_info", "picture")
    }.compact
  end

  def correlate_block_list
    track_step(:block_list_check) do
      # Set x_handle from active social connection if user doesn't have one
      x_conn = @user.social_connections.active.x.first
      if x_conn&.username.present? && @user.x_handle.blank?
        @user.update_column(:x_handle, x_conn.username)
      end

      matches = BlockListMatcher.check_user(@user)
      identity_matches = IdentityBlock.match_user(@user)

      @screening.update!(
        block_list_matches: matches.map { |m|
          {
            match_type: m.match_type,
            confidence: m.confidence,
            blocked_account_id: m.blocked_account.id,
            username: m.blocked_account.username,
            display_name: m.blocked_account.display_name,
            blocked: m.blocked_account.blocked_by_garrytan,
            muted: m.blocked_account.muted_by_garrytan
          }
        },
        identity_block_matches: identity_matches.map { |ib|
          { id: ib.id, value: ib.value, block_type: ib.block_type, reason: ib.reason }
        }
      )

      { matches_count: matches.size, identity_block_matches_count: identity_matches.size }
    end
  end

  def score_affinity
    @screening.update!(screening_status: "scoring")

    # Short-circuit: block list or identity block matches → score 0, skip LLM
    x_matches = @screening.block_list_matches || []
    id_matches = @screening.identity_block_matches || []

    if x_matches.any? || id_matches.any?
      reasoning = build_block_reasoning(x_matches, id_matches)

      @screening.update!(
        affinity_score: 0,
        affinity_reasoning: reasoning,
        flags: [{ "category" => "block_list_match", "severity" => "high", "detail" => reasoning }],
        admin_summary: reasoning.truncate(200)
      )

      prev = @screening.score_history&.last
      @screening.update!(score_history: (@screening.score_history || []) + [{
        "score" => 0,
        "previous_score" => prev&.dig("score"),
        "delta" => prev ? (0 - prev["score"].to_i) : nil,
        "scored_at" => Time.current.iso8601,
        "trigger" => "block_list_match"
      }])

      return { affinity_score: 0, reasoning: reasoning, flags: @screening.flags, admin_summary: @screening.admin_summary }
    end

    track_step(:llm_call) do
      begin
        scorer = ApplicantAffinityScorer.new(@screening)
        result = scorer.score

        @screening.update!(
          affinity_score: result[:affinity_score],
          affinity_reasoning: result[:reasoning],
          flags: result[:flags],
          admin_summary: result[:admin_summary],
          web_search_results: result[:web_search_results]
        )

        # Seed score_history with initial entry for sparkline display
        if result[:affinity_score] && (@screening.score_history.blank? || @screening.score_history.empty?)
          @screening.update!(score_history: [{
            "score" => result[:affinity_score],
            "previous_score" => nil,
            "delta" => nil,
            "scored_at" => Time.current.iso8601,
            "trigger" => "initial"
          }])
        end

        result
      rescue ApplicantAffinityScorer::Error => e
        Rails.logger.error("[ApplicantScreeningService] Scoring failed: #{e.message}")
        @screening.update!(last_error: "Scoring failed: #{e.message}")
        { "error" => "Scoring failed: #{e.message}" }
      end
    end
  end

  def assign_channels
    track_step(:channel_assignment) do
      begin
        assigner = ApplicantChannelAssigner.new(@user)
        assignments = assigner.assign!
        { channels_assigned: assignments.size }
      rescue => e
        Rails.logger.error("[ApplicantScreeningService] Channel assignment failed: #{e.message}")
        { "error" => "Channel assignment failed: #{e.message}" }
      end
    end
  end

  def extract_application_memories
    track_step(:memory_extraction) do
      begin
        extractor = ApplicationMemoryExtractor.new(@user)
        memories = extractor.extract!
        { memories_created: memories.size }
      rescue => e
        Rails.logger.error("[ApplicantScreeningService] Memory extraction failed: #{e.message}")
        { "error" => "Memory extraction failed: #{e.message}" }
      end
    end
  end

  def build_block_reasoning(x_matches, id_matches)
    parts = []

    if x_matches.any?
      usernames = x_matches.map { |m| m["username"] || m[:username] }.compact.join(", ")
      parts << "X block/mute list match: #{usernames}" if usernames.present?
      parts << "X block/mute list match (#{x_matches.size} account#{"s" if x_matches.size > 1})" if usernames.blank?
    end

    if id_matches.any?
      details = id_matches.map { |m| "#{m["block_type"] || m[:block_type]}: #{m["value"] || m[:value]}" }.join(", ")
      parts << "Identity block match: #{details}"
    end

    parts.join(". ") + ". Affinity score set to 0 — admin review required."
  end
end
