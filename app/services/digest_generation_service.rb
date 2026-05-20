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

  # Per-recipient generation jobs are fanned out in batches via
  # ActiveJob.perform_all_later so a ~5k-subscriber digest is a handful of
  # bulk inserts into solid_queue_jobs instead of 5,000 sequential
  # perform_later round-trips (the latter is what froze the "Generate New
  # Digest" request for 30s+ — see DigestRunGenerationJob).
  ENQUEUE_BATCH_SIZE = 1_000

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

  # Synchronous, request-safe. Determines the period and creates the
  # DigestRun in `generating` — that's it. The post catalog (bounded but
  # ~1s on staging) is built lazily by fan_out! in the job, NOT here, so
  # the controller can redirect to the reviewer in tens of milliseconds.
  # The catalog is only read by per-recipient UserEmailGenerationJobs
  # which run strictly after fan_out!, so deferring is safe.
  def claim!(frequency = "daily", triggered_by = "manual", audience: "all", special_instructions: nil, period_start: nil, period_end: nil, writing_voice_id: nil)
    log "[DigestGenerationService].claim! - frequency=#{frequency} triggered_by=#{triggered_by} audience=#{audience}"

    period_end ||= Time.current
    period_start ||= self.class.default_period_start(period_end, frequency: frequency)

    DigestRun.create!(
      frequency: frequency,
      status: "generating",
      audience: audience,
      special_instructions: special_instructions,
      triggered_by: triggered_by,
      # post_catalog left at column default ([]); built in fan_out!
      period_start: period_start,
      period_end: period_end,
      generation_started_at: Time.current,
      writing_voice_id: writing_voice_id
    )
  end

  # Expensive: build the post catalog (deferred from claim!), resolve
  # eligible subscribers, bulk-insert one UserEmail per subscriber, and fan
  # out per-recipient generation jobs in bulk. Runs inside
  # DigestRunGenerationJob, off the request thread.
  #
  # `newsroom:` is required when the run has no post_catalog yet (the
  # normal claim! → job path) — DigestRun has no newsroom column, so the
  # caller passes it. generate! (synchronous, has @newsroom) and the job
  # (resolves Newsroom from a slug arg) both supply it.
  #
  # Idempotent: only proceeds when the run is still `generating` AND has no
  # rows yet. A SolidQueue retry (deploy SIGTERM, watchdog) finds rows
  # already inserted and no-ops rather than double-inserting subscribers.
  def self.fan_out!(run, limit: nil, newsroom: nil)
    return run unless run.status == "generating"
    return run if run.user_emails.exists?

    if Array(run.post_catalog).empty?
      raise ArgumentError, "DigestGenerationService.fan_out!: run##{run.id} has no post_catalog and no newsroom: was passed to build one" unless newsroom
      catalog = new(newsroom: newsroom).send(:build_post_catalog, run.period_start, run.period_end, run.frequency)
      run.update!(post_catalog: catalog)
      Rails.logger.info "[DigestGenerationService] DigestRun##{run.id} built post_catalog (#{catalog.size} posts) in fan_out!"
    end

    users = eligible_users(run.frequency, run.audience).includes(:membership)
    users = users.order(:id).limit(limit.to_i) if limit.present? && limit.to_i > 0
    users = users.to_a
    run.update!(total_count: users.size)

    if users.empty?
      run.mark_ready_for_review!
      return run
    end

    add_users_to_run!(run, users: users)
    Rails.logger.info "[DigestGenerationService] DigestRun##{run.id} queued #{run.total_count} generation jobs"
    run
  end

  # Synchronous combined path. Kept for cron (DigestGenerationJob) and tests
  # that want the whole thing inline; the controller uses claim! +
  # DigestRunGenerationJob instead so the web request returns immediately.
  def generate!(frequency = "daily", triggered_by = "manual", audience: "all", special_instructions: nil, period_start: nil, period_end: nil, limit: nil, writing_voice_id: nil)
    run = claim!(
      frequency, triggered_by,
      audience: audience,
      special_instructions: special_instructions,
      period_start: period_start,
      period_end: period_end,
      writing_voice_id: writing_voice_id
    )
    self.class.fan_out!(run, limit: limit, newsroom: @newsroom)
    run
  end

  # Find eligible users who are NOT already in a digest run.
  # Used by regenerate scopes to add more users incrementally.
  # Pass count: nil (default) to return ALL eligible users not in the run.
  def additional_eligible_users(digest_run, count: nil)
    existing_user_ids = digest_run.user_emails.pluck(:user_id)
    scope = self.class.eligible_users(digest_run.frequency, digest_run.audience)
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
      # Bulk-enqueue in batches. The old `find_each { perform_later }` did
      # one solid_queue INSERT per subscriber — a 5k digest froze the
      # request for 30s+. ActiveJob.perform_all_later -> SolidQueue
      # enqueue_all is a single multi-row insert per batch.
      run.user_emails.where(user_id: users.map(&:id), status: "pending")
        .pluck(:id).each_slice(ENQUEUE_BATCH_SIZE) do |email_ids|
          ActiveJob.perform_all_later(email_ids.map { |id| UserEmailGenerationJob.new(id) })
        end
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

  # Class method (no @newsroom usage) so fan_out! can resolve subscribers
  # from DigestRunGenerationJob without a newsroom in scope.
  def self.eligible_users(frequency, audience)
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
