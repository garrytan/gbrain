class DigestGenerationService
  include VerboseLogging

  # Compute the default period start for the next digest run.
  # Public so the admin UI can display it as a default.
  def self.default_period_start(period_end = Time.current)
    last_run = DigestRun.where(status: "sent").order(period_end: :desc).first
    if last_run&.period_end
      last_run.period_end
    else
      period_end - 7.days
    end
  end

  def generate!(frequency = "weekly", triggered_by = "manual", audience: "active", special_instructions: nil, period_start: nil, period_end: nil)
    log "[DigestGenerationService].generate! - frequency=#{frequency} triggered_by=#{triggered_by} audience=#{audience}"

    # 1. Determine period (use overrides if provided)
    period_end ||= Time.current
    period_start ||= self.class.default_period_start(period_end)
    log "[DigestGenerationService].generate! - period: #{period_start.strftime('%b %d %H:%M')} to #{period_end.strftime('%b %d %H:%M')}"

    # 2. Precompute post catalog
    post_catalog = build_post_catalog(period_start, period_end)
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

    # 3. Find eligible users
    users = eligible_users(frequency, audience)
    run.update!(total_count: users.size)
    log "[DigestGenerationService].generate! - #{users.size} eligible users"

    if users.empty?
      run.mark_ready_for_review!
      return run
    end

    # 4. Bulk insert UserEmail records (digest type)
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

    # 5. Fan out generation jobs
    run.user_emails.where(status: "pending").find_each do |email|
      UserEmailGenerationJob.perform_later(email.id)
    end

    log "[DigestGenerationService].generate! - queued #{users.size} generation jobs"
    run
  end

  private

  def determine_period_start(period_end)
    self.class.default_period_start(period_end)
  end

  def build_post_catalog(period_start, period_end)
    # In development, anchor the window to the most recent post instead of now
    if Rails.env.development?
      latest = Post.published.maximum(:published_at)
      if latest
        period_end = latest
        period_start = latest - 7.days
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

  def eligible_users(_frequency, audience)
    scope = User.real.where(email_frequency: "weekly")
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
