class DigestGenerationService
  include VerboseLogging

  # Newsroom this digest is being generated for. Required at construction
  # so the post catalog scopes to the right newsroom — RA content must
  # never leak into a GL digest, and silent fallbacks are how that bug
  # got into prod in the first place.
  #
  # The default is `Current.newsroom`, which the web admin path sets via
  # ApplicationController#set_current_outlet. Cron / job callers MUST
  # pass `newsroom:` explicitly because Current is not set in jobs. Nil
  # is a hard error — better to crash a cron run than to silently scope
  # to whichever newsroom happened to be in flight (or none at all).
  #
  # Today only GL ships a digest. When/if RA or another newsroom adopts
  # digests, the caller passes `newsroom: <that_newsroom>`. No edit to
  # this service.
  attr_reader :newsroom

  def initialize(newsroom: Current.newsroom)
    @newsroom = newsroom or raise ArgumentError,
      "newsroom required: Current.newsroom is nil and no `newsroom:` kwarg was passed. " \
      "Cron/job callers must pass `newsroom:` explicitly; web callers rely on Current.newsroom."
  end

  # Compute the default period start for the next digest run.
  # Public so the admin UI can display it as a default.
  #
  # Finds last run that actually reached people (sent_count >= 100),
  # regardless of final status. A "failed" run that sent 2000 emails
  # still delivered that content — we must not re-send the same posts.
  #
  # Hybrid lookup: same-frequency first, any-frequency fallback.
  # The fallback handles the weekly→daily migration transition:
  # after migration, users flip to "daily" but their last digest
  # was a "weekly" run. Once the first daily run completes, the
  # fallback is never hit again.
  def self.default_period_start(period_end = Time.current, frequency: "daily")
    big_run_scope = DigestRun.where("sent_count >= ?", 100)
      .where(deleted_at: nil)
      .where.not(period_end: nil)
      .order(period_end: :desc)

    last_big_run = big_run_scope.where(frequency: frequency).first
    last_big_run ||= big_run_scope.first  # cross-frequency fallback (still used when no same-freq history exists)

    fallback = frequency == "daily" ? 1.day : 7.days
    floor = period_end - fallback
    # Cap by the frequency-appropriate floor: a weekly digest must always cover
    # >= 7 days even if the cross-frequency fallback picked a more recent
    # daily run's period_end. Otherwise accepting defaults silently produces a
    # 1-day "weekly" digest.
    if last_big_run&.period_end
      [last_big_run.period_end, floor].min
    else
      floor
    end
  end

  def generate!(frequency = "daily", triggered_by = "manual", audience: "all", special_instructions: nil, period_start: nil, period_end: nil, limit: nil, writing_voice_id: nil)
    log "[DigestGenerationService].generate! - frequency=#{frequency} triggered_by=#{triggered_by} audience=#{audience}"

    # 1. Determine period (use overrides if provided)
    period_end ||= Time.current
    period_start ||= self.class.default_period_start(period_end, frequency: frequency)
    log "[DigestGenerationService].generate! - period: #{period_start.strftime('%b %d %H:%M')} to #{period_end.strftime('%b %d %H:%M')}"

    # 2. Precompute post catalog
    post_catalog = build_post_catalog(period_start, period_end, frequency)
    log "[DigestGenerationService].generate! - #{post_catalog.size} posts in catalog"

    # 3. Create DigestRun
    run = DigestRun.create!(
      frequency: frequency,
      status: "generating",
      audience: audience,
      special_instructions: special_instructions,
      triggered_by: triggered_by,
      post_catalog: post_catalog,
      period_start: period_start,
      period_end: period_end,
      generation_started_at: Time.current,
      writing_voice_id: writing_voice_id
    )

    # 4. Find eligible users (with optional limit for partial generation)
    users = eligible_users(frequency, audience)
    if limit.present? && limit.to_i > 0
      users = users.order(:id).limit(limit.to_i)
    end
    run.update!(total_count: users.count)
    log "[DigestGenerationService].generate! - #{users.count} eligible users"

    if users.count == 0
      run.mark_ready_for_review!
      return run
    end

    # 5. Bulk insert UserEmail records + fan out generation jobs
    self.class.add_users_to_run!(run, users: users)

    log "[DigestGenerationService].generate! - queued #{run.total_count} generation jobs"
    run
  end

  # Find eligible users who are NOT already in a digest run.
  # Used by regenerate scopes to add more users incrementally.
  # Pass count: nil (default) to return ALL eligible users not in the run.
  def additional_eligible_users(digest_run, count: nil)
    existing_user_ids = digest_run.user_emails.pluck(:user_id)
    scope = eligible_users(digest_run.frequency, digest_run.audience)
      .where.not(id: existing_user_ids)
      .order(:id)
    scope = scope.limit(count) if count
    scope
  end

  # Bulk insert UserEmail records for a set of users and queue generation jobs.
  # Single source of truth for the insert schema (used by generate! and regenerate).
  # Pass queue_jobs: false when the caller will handle job queuing (e.g. regenerate "all" scope).
  def self.add_users_to_run!(run, users:, queue_jobs: true)
    return 0 if users.respond_to?(:none?) ? users.none? : users.empty?

    attrs = users.map do |user|
      {
        digest_run_id: run.id,
        user_id: user.id,
        email_type: "digest",
        status: "pending",
        membership_status: user.membership&.status || "none",
        user_context: {},
        post_data: {},
        created_at: Time.current,
        updated_at: Time.current
      }
    end
    UserEmail.insert_all(attrs)

    new_count = users.respond_to?(:count) ? users.count : users.size
    run.update!(total_count: run.total_count + new_count) unless run.total_count == new_count

    if queue_jobs
      run.user_emails.where(user_id: users.map(&:id), status: "pending")
        .find_each { |e| UserEmailGenerationJob.perform_later(e.id) }
    end

    new_count
  end

  private

  def build_post_catalog(period_start, period_end, frequency)
    # ALL post queries in this method MUST go through `base_posts`.
    # `@newsroom` is required at construction time (raises on nil).
    base_posts = @newsroom.posts

    # In development, anchor the window to the most recent post instead of now
    if Rails.env.development?
      latest = base_posts.published.maximum(:published_at)
      if latest
        period_end = latest
        period_start = latest - (frequency == "daily" ? 1.day : 7.days)
      end
    end

    posts = base_posts.published
      .where(published_at: period_start..period_end)
      .includes(:channels, :featured_content_media, :stories)
      .order(published_at: :desc)

    # Production fallback: if still nothing, use most recent posts
    # but exclude posts already in recent runs' catalogs to avoid duplication
    if posts.none?
      recent_catalog_ids = DigestRun.where("sent_count >= ?", 1)
        .where("created_at > ?", 7.days.ago)
        .pluck(:post_catalog)
        .flat_map { |catalog|
          catalog = JSON.parse(catalog) if catalog.is_a?(String)
          next [] unless catalog.is_a?(Array)
          catalog.map { |p| p["id"] || p[:id] }
        }
        .compact

      posts = base_posts.published
        .where.not(id: recent_catalog_ids)
        .includes(:channels, :featured_content_media, :stories)
        .order(published_at: :desc)
        .limit(20)

      # Final fallback: if nothing left after excluding recent, use all recent
      if posts.none?
        posts = base_posts.published
          .includes(:channels, :featured_content_media, :stories)
          .order(published_at: :desc)
          .limit(20)
      end

      log "[DigestGenerationService].build_post_catalog - no posts in window, falling back to #{posts.size} most recent"
    end

    # Deduplicate by story: when multiple posts belong to the same story,
    # keep only the most recent one. Prevents 3 Vicha articles in one email.
    posts_array = posts.to_a
    posts_with_stories = posts_array.select { |p| p.story_ids.any? }
    seen_story_ids = Set.new
    dupes = Set.new

    posts_with_stories.each do |post|
      if post.story_ids.any? { |sid| seen_story_ids.include?(sid) }
        dupes << post.id
      else
        seen_story_ids.merge(post.story_ids)
      end
    end

    posts_array.reject! { |p| dupes.include?(p.id) }

    posts_array.map do |post|
      {
        id: post.id,
        title: post.title,
        tldr: post.tldr || post.subtitle,
        url: post_url(post),
        channels: post.channels.map(&:display_name),
        read_time_minutes: post.read_time_minutes,
        published_at: post.published_at&.strftime("%b %d"),
        featured_media_id: post.featured_content_media&.id,
        featured_image_url: post.featured_content_media&.email_url
      }
    end
  end

  def eligible_users(frequency, audience)
    # TODO: revert to [frequency] only when we relaunch daily digests
    freq_filter = frequency == "weekly" ? %w[daily weekly] : [frequency]
    scope = User.real.not_blocked.where(email_frequency: freq_filter)
      .where.not(email_address: [nil, ""])

    if audience == "sample"
      # Sample: all statuses except rejected, random 20 for testing
      scope = scope.left_joins(:membership).where.not(memberships: { status: "rejected" }).or(
        scope.left_joins(:membership).where(memberships: { id: nil })
      )
    elsif audience == "active"
      scope = scope.joins(:membership).where.not(memberships: { status: "rejected" })
    else
      # "all" audience - include users without membership
      scope = scope.left_joins(:membership).where.not(memberships: { status: "rejected" }).or(
        scope.left_joins(:membership).where(memberships: { id: nil })
      )
    end

    # Filter out bounced emails
    bounced_emails = EmailEvent.where(event_type: %w[bounced complained])
      .select(:email_address).distinct.pluck(:email_address)

    scope = scope.where.not(email_address: bounced_emails) if bounced_emails.any?

    users = scope.distinct
    if audience == "sample"
      ids = users.pluck(:id).shuffle.first(20)
      User.where(id: ids)
    else
      users
    end
  end

  def post_url(post)
    url_opts = Rails.application.config.action_mailer.default_url_options || {}
    Rails.application.routes.url_helpers.post_url(
      post,
      host: url_opts[:host] || "garryslist.org",
      port: url_opts[:port],
      protocol: url_opts[:protocol] || "https"
    )
  rescue => e
    "https://garryslist.org/posts/#{post.slug || post.id}"
  end
end
