class DigestGenerationService
  include VerboseLogging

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
      .where.not(period_end: nil)
      .order(period_end: :desc)

    last_big_run = big_run_scope.where(frequency: frequency).first
    last_big_run ||= big_run_scope.first  # cross-frequency fallback

    if last_big_run&.period_end
      last_big_run.period_end
    else
      fallback = frequency == "daily" ? 1.day : 7.days
      period_end - fallback
    end
  end

  def generate!(frequency = "daily", triggered_by = "manual", audience: "active", special_instructions: nil, period_start: nil, period_end: nil)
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
      generation_started_at: Time.current
    )

    # 4. Find eligible users
    users = eligible_users(frequency, audience)
    run.update!(total_count: users.size)
    log "[DigestGenerationService].generate! - #{users.size} eligible users"

    if users.empty?
      run.mark_ready_for_review!
      return run
    end

    # 5. Bulk insert UserEmail records (digest type)
    email_attrs = users.map do |user|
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

    UserEmail.insert_all(email_attrs)

    # 6. Fan out generation jobs
    run.user_emails.where(status: "pending").find_each do |email|
      UserEmailGenerationJob.perform_later(email.id)
    end

    log "[DigestGenerationService].generate! - queued #{users.size} generation jobs"
    run
  end

  private

  def build_post_catalog(period_start, period_end, frequency)
    # In development, anchor the window to the most recent post instead of now
    if Rails.env.development?
      latest = Post.published.maximum(:published_at)
      if latest
        period_end = latest
        period_start = latest - (frequency == "daily" ? 1.day : 7.days)
      end
    end

    posts = Post.published
      .where(published_at: period_start..period_end)
      .includes(:channels, :featured_content_media)
      .order(view_count_7d: :desc)

    # Production fallback: if still nothing, use most recent posts
    if posts.none?
      posts = Post.published
        .includes(:channels, :featured_content_media)
        .order(published_at: :desc)
        .limit(20)
      log "[DigestGenerationService].build_post_catalog - no posts in window, falling back to 20 most recent"
    end

    posts.map do |post|
      {
        id: post.id,
        title: post.title,
        tldr: post.tldr || post.subtitle,
        url: post_url(post),
        channels: post.channels.map(&:display_name),
        view_count_7d: post.view_count_7d,
        read_time_minutes: post.read_time_minutes,
        published_at: post.published_at&.strftime("%b %d"),
        featured_media_id: post.featured_content_media&.id,
        featured_image_url: post.featured_content_media&.email_url
      }
    end
  end

  def eligible_users(frequency, audience)
    scope = User.real.where(email_frequency: frequency)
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
