class DigestContextBuilder
  include VerboseLogging
  include EngagementTierConcern
  include UserProfileConcern

  # Build user context and enrich post catalog for one user.
  # Returns { user_context:, posts: } or nil if user should be skipped.
  def self.build(user, post_catalog, action_group_catalog: nil)
    new(user, post_catalog, action_group_catalog: action_group_catalog).build
  end

  def initialize(user, post_catalog, action_group_catalog: nil)
    @user = user
    @membership = user.membership
    @profile = user.political_profile
    @post_catalog = post_catalog
    @action_group_catalog = action_group_catalog
  end

  def build
    return nil unless eligible?

    posts = enrich_posts
    if posts.blank?
      log "[DigestContextBuilder] No new posts for #{@user.name} after dedup — skipping"
      return nil
    end

    {
      user_context: build_user_context,
      posts: posts
    }
  end

  private

  def eligible?
    return false if @user.email_address.blank?
    return false if @membership&.rejected?
    return false if EmailEvent.bounced?(@user.email_address)
    true
  end

  def build_user_context
    # Start with shared profile fields
    context = build_user_profile(@user)

    # Add digest-specific fields
    context.merge!(
      days_since_signup: days_since_signup,
      is_first_digest: @user.last_digest_sent_at.nil?,
      last_digest_sent_at: @user.last_digest_sent_at&.strftime("%b %d, %Y"),

      # Previous digest replies
      recent_replies: build_recent_replies,

      # Follow-ups from previous chats
      follow_ups: build_follow_ups,

      # Personalization history (what personal touches we already used)
      personalization_history: build_personalization_history,

      # Previous digest subjects (so LLM avoids repeating the same lead story)
      previous_subjects: build_previous_subjects,

      # How many digests this user has received (helps LLM calibrate tone)
      digest_count: sent_digest_count,

      # Post IDs already emailed to this user (for auditing dedup)
      previously_sent_post_ids: previously_sent_post_ids.to_a,

      # Engagement directive (string or nil) — passed through to DigestPromptBuilder
      engagement_directive: engagement_style_directive(@user),

      # Political expertise level — controls how much context to give before opinions
      expertise_level: compute_expertise_level,

      # Action group CTA data (when feature is enabled)
      **action_group_context
    ).reject { |_k, v| v.nil? || (v.respond_to?(:empty?) && v.empty?) }
  end

  def days_since_signup
    (Date.current - @user.created_at.to_date).to_i
  end

  def build_recent_reads
    @user.article_views
      .engaged
      .recent(14)
      .includes(:post)
      .map { |v| { title: v.post.title, days_ago: (Date.current - v.visited_at.to_date).to_i } }
  end

  def build_recent_replies
    @user.digest_replies
      .where(processing_status: "processed")
      .order(created_at: :desc)
      .limit(3)
      .map { |r| { body: r.extracted_body || r.raw_body, date: r.created_at.strftime("%b %d") } }
  end

  def build_follow_ups
    follow_ups = @user.follow_ups.for_digest.limit(3)
    return [] if follow_ups.empty?

    result = follow_ups.map(&:to_context_string)
    follow_ups.update_all(status: "surfaced_in_digest", surfaced_at: Time.current)
    result
  end

  def build_personalization_history
    @user.digest_emails
      .where(status: "sent")
      .where.not(personal_references: {})
      .order(sent_at: :desc)
      .limit(3)
      .map do |email|
        refs = email.personal_references
        refs = {} unless refs.is_a?(Hash)
        {
          date: email.sent_at&.strftime("%b %d"),
          references: refs
        }
      end
  end

  # Previous digest subject lines sent to this user (14-day lookback).
  # Passed to the LLM so it avoids repeating the same lead story.
  def build_previous_subjects
    @user.digest_emails
      .joins(:digest_run)
      .where(status: "sent")
      .where("user_emails.sent_at > ?", 14.days.ago)
      .where(digest_runs: { deleted_at: nil })
      .order("user_emails.sent_at DESC")
      .limit(5)
      .pluck(:generated_subject, "user_emails.sent_at")
      .map { |subject, date| { subject: subject, date: date&.strftime("%b %d") } }
      .reject { |h| h[:subject].blank? || h[:date].blank? }
  end

  # Enrich post catalog with per-user data, filtering out posts already sent
  def enrich_posts
    return @post_catalog if @post_catalog.blank?

    read_post_ids = @user.article_views.pluck(:post_id).to_set
    sent_ids = previously_sent_post_ids
    user_channel_names = @user.channel_preferences
      .includes(:channel)
      .map { |p| p.channel.display_name }
      .to_set

    relevance_scores = compute_relevance_scores

    enriched = @post_catalog.filter_map do |post_data|
      post_data = post_data.dup
      post_id = post_data[:id] || post_data["id"]

      # Skip posts already emailed to this user in recent digests
      next if sent_ids.include?(post_id)
      # Skip posts the user has already read on the site
      next if read_post_ids.include?(post_id)

      post_channels = post_data[:channels] || post_data["channels"] || []

      post_data[:user_has_read] = read_post_ids.include?(post_id)
      post_data[:user_channel_match] = post_channels.select { |ch| user_channel_names.include?(ch) }
      post_data[:relevance_score] = relevance_scores[post_id] if relevance_scores[post_id]
      post_data
    end

    # Sort by relevance so the LLM sees each user's most relevant articles first.
    # Posts without a relevance score go to the end in original catalog order.
    enriched.sort_by { |p| -(p[:relevance_score] || 0) }
  end

  # Use ContentRelevanceService to compute per-post relevance scores
  # based on the user's interests (channel prefs, issue positions, memories).
  # Returns { post_id => score } hash, empty if user has no interest signals.
  def compute_relevance_scores
    return {} unless has_interest_signals?

    # Digest is GL-only by product design (Root Access has no email features).
    # Pass newsroom: explicitly so the channel-expansion step inside
    # ContentRelevanceService also stays in-newsroom (without it, GL interests
    # could match RA-named channels).
    results = ContentRelevanceService.for_user(@user, limit: 20,
      source_scope: ContentSource.where(source_type: "blog_post", newsroom: Newsroom.default),
      newsroom: Newsroom.default)

    scores = {}
    results.each_with_index do |chunk, rank|
      post_id = chunk.content_source.metadata&.dig("post_id")&.to_i
      next unless post_id
      scores[post_id] ||= 1.0 / (1 + rank)
    end
    scores
  rescue Faraday::TooManyRequestsError, Faraday::ServerError, Faraday::ConnectionFailed => e
    # Re-raise timeouts — they indicate a stuck connection that should fail the job,
    # not silently degrade. TimeoutError is a subclass of ServerError.
    raise if e.is_a?(Faraday::TimeoutError)
    Rails.logger.warn("[DigestContextBuilder] Relevance scoring failed (transient): #{e.message}")
    {}
  end

  def sent_digest_count
    @_sent_digest_count ||= @user.digest_emails.where(status: "sent").count
  end

  # Post IDs already emailed to this user in recent digests (7-day lookback).
  # Covers both daily and weekly cadences. Excludes archived runs so that
  # archiving a bad run (e.g. blank sends) removes its dedup effect.
  def previously_sent_post_ids
    @_previously_sent_post_ids ||= begin
      recent = @user.digest_emails
        .joins(:digest_run)
        .where(status: "sent")
        .where("user_emails.sent_at > ?", 7.days.ago)
        .where(digest_runs: { deleted_at: nil })

      ids = Set.new
      recent.pluck(:post_data).each do |post_data|
        posts = post_data&.dig("posts") || []
        posts.each { |p| ids << (p["id"] || p[:id]) }
      end
      ids
    end
  end

  def has_interest_signals?
    @user.channel_preferences.support.any? ||
      @profile&.issue_positions.present? ||
      @user.memories.active.high_confidence.where(category: %w[issue politician]).any?
  end

  def action_group_context
    return {} unless @action_group_catalog.present? && FeatureFlag.enabled?(:digest_action_group_cta)

    joined_ids = @user.action_group_memberships.pluck(:action_group_id).to_set
    civic_issues = @membership&.civic_issues_selected || []
    civic_issues = JSON.parse(civic_issues) if civic_issues.is_a?(String)

    {
      action_groups: @action_group_catalog,
      joined_action_group_ids: joined_ids.to_a,
      civic_issues_selected: civic_issues
    }
  end

  # Heuristic expertise level from existing user data.
  # "novice" = explain issues before opining, "engaged" = standard, "operator" = insider tone.
  def compute_expertise_level
    has_positions = @profile&.issue_positions.present?
    has_essays = @membership && ESSAY_FIELDS.any? { |f| @membership.send(f).present? }
    expertise_memories = @user.memories.active.where(category: "expertise").count
    profile_complete = @profile&.completeness_score.to_i >= 30
    digest_count = sent_digest_count

    if has_positions && (has_essays || expertise_memories >= 10) && profile_complete
      "operator"
    elsif has_positions || has_essays || digest_count >= 10
      "engaged"
    else
      "novice"
    end
  end
end
