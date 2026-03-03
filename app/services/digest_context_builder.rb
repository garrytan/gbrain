class DigestContextBuilder
  include VerboseLogging
  include EngagementTierConcern

  ESSAY_FIELDS = %i[why_join civic_issues grew_up civic_anger_story most_broken influential_leader].freeze

  # Build user context and enrich post catalog for one user.
  # Returns { user_context:, posts: } or nil if user should be skipped.
  def self.build(user, post_catalog)
    new(user, post_catalog).build
  end

  def initialize(user, post_catalog)
    @user = user
    @membership = user.membership
    @profile = user.political_profile
    @post_catalog = post_catalog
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
    return false if @user.engagement_tier == :negative
    true
  end

  def build_user_context
    {
      first_name: @user.first_name,
      full_name: @user.name,
      email: @user.email_address,
      membership_status: membership_status,
      membership_status_context: membership_status_context,
      days_since_signup: days_since_signup,
      is_first_digest: @user.last_digest_sent_at.nil?,
      last_digest_sent_at: @user.last_digest_sent_at&.strftime("%b %d, %Y"),

      # Political profile
      political_origin_story: @profile&.political_origin_story,
      political_goals: @profile&.political_goals,
      garrys_list_motivation: @profile&.garrys_list_motivation,
      issue_positions: @profile&.issue_positions,
      admired_politicians: @profile&.admired_politicians,
      disliked_politicians: @profile&.disliked_politicians,
      profile_summary: @profile&.profile_summary,

      # Memories from chat
      memories: build_memories,

      # Application essays
      essays: build_essays,

      # Channel preferences
      supported_channels: build_channel_prefs("support"),
      opposed_channels: build_channel_prefs("oppose"),

      # Location
      city: @user.city,
      state: @user.state,
      districts: @user.districts,

      # Previous digest replies
      recent_replies: build_recent_replies,

      # Follow-ups from previous chats
      follow_ups: build_follow_ups,

      # Personalization history (what personal touches we already used)
      personalization_history: build_personalization_history,

      # How many digests this user has received (helps LLM calibrate tone)
      digest_count: sent_digest_count,

      # Post IDs already emailed to this user (for auditing dedup)
      previously_sent_post_ids: previously_sent_post_ids.to_a,

      # Engagement directive (string or nil) — passed through to DigestPromptBuilder
      engagement_directive: engagement_style_directive(@user),

      # Political expertise level — controls how much context to give before opinions
      expertise_level: compute_expertise_level
    }.reject { |_k, v| v.nil? || (v.respond_to?(:empty?) && v.empty?) }
  end

  def membership_status
    return "no_membership" unless @membership
    @membership.status
  end

  def membership_status_context
    return "No membership record" unless @membership

    case @membership.status
    when "active"
      since = @membership.activated_at&.strftime("%b %Y") || "recently"
      if @membership.lifetime?
        "Lifetime member since #{since}"
      else
        "Active member since #{since}"
      end
    when "approved"
      "Approved member"
    when "applied"
      "Application submitted, pending review"
    when "draft"
      "Started application but hasn't submitted"
    when "expired"
      expired_at = @membership.expires_at&.strftime("%b %Y") || "recently"
      "Membership expired #{expired_at}"
    else
      @membership.status.humanize
    end
  end

  def days_since_signup
    (Date.current - @user.created_at.to_date).to_i
  end

  def build_memories
    @user.memories
      .active
      .high_confidence
      .recent
      .limit(15)
      .map(&:to_context_string)
  end

  def build_essays
    return {} unless @membership

    essays = {}
    ESSAY_FIELDS.each do |field|
      value = @membership.send(field)
      essays[field] = value if value.present?
    end
    essays
  end

  def build_channel_prefs(stance)
    @user.channel_preferences
      .where(stance: stance)
      .includes(:channel)
      .map { |p| { name: p.channel.display_name, confidence: p.confidence } }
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
        {
          date: email.sent_at&.strftime("%b %d"),
          references: email.personal_references
        }
      end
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

    @post_catalog.filter_map do |post_data|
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
  end

  # Use ContentRelevanceService to compute per-post relevance scores
  # based on the user's interests (channel prefs, issue positions, memories).
  # Returns { post_id => score } hash, empty if user has no interest signals.
  def compute_relevance_scores
    return {} unless has_interest_signals?

    results = ContentRelevanceService.for_user(@user, limit: 20,
      source_scope: ContentSource.where(source_type: "blog_post"))

    scores = {}
    results.each_with_index do |chunk, rank|
      post_id = chunk.content_source.metadata&.dig("post_id")&.to_i
      next unless post_id
      scores[post_id] ||= 1.0 / (1 + rank)
    end
    scores
  rescue => e
    Rails.logger.warn("[DigestContextBuilder] Relevance scoring failed: #{e.message}")
    {}
  end

  def sent_digest_count
    @_sent_digest_count ||= @user.digest_emails.where(status: "sent").count
  end

  # Post IDs already emailed to this user in recent digests (7-day lookback).
  # Covers both daily and weekly cadences.
  def previously_sent_post_ids
    @_previously_sent_post_ids ||= begin
      recent = @user.digest_emails
        .where(status: "sent")
        .where("sent_at > ?", 7.days.ago)

      ids = Set.new
      recent.find_each do |email|
        posts = email.post_data&.dig("posts") || []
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
