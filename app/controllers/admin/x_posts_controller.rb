class Admin::XPostsController < Admin::BaseController
  # Admin is GL-only during the per-newsroom transition. We render each
  # XPost's GL ingestion row's pipeline state, not the legacy XPost
  # processing_step columns (which ProcessJob no longer writes to).
  #
  # No permit declaration on purpose — Authorizable's default-deny treats this
  # as super-admin-only. A non-super-admin reaching this controller via the RA
  # hostname could otherwise read AND mutate GL pipeline data (retry, retry_all)
  # because @admin_newsroom is hardcoded to Newsroom.default. Per-newsroom
  # admin UI is V2 work; until then, only super-admins (current_user.admin?)
  # may operate these views.
  before_action :set_admin_newsroom

  def index
    # Eager-load the GL ingestion + the bundle/post via that ingestion.
    # newsroom_id is parameterized via sanitize_sql_array so the join clause
    # doesn't grow a refactor-sensitive interpolation site.
    join_sql = ActiveRecord::Base.sanitize_sql_array([
      "LEFT JOIN x_post_ingestions admin_ingestion " \
        "ON admin_ingestion.x_post_id = x_posts.id " \
        "AND admin_ingestion.newsroom_id = ?",
      @admin_newsroom.id
    ])
    x_posts = XPost
      .joins(join_sql)
      .includes(:content_source, :x_account, ingestions: [:content_bundle, :post])
      .select("x_posts.*, admin_ingestion.processing_step AS admin_step, " \
              "admin_ingestion.post_id AS admin_post_id, " \
              "admin_ingestion.content_bundle_id AS admin_bundle_id")
      .order(tweeted_at: :desc)

    # Filter by processing_step (reads the GL ingestion row).
    if params[:step].present?
      x_posts = x_posts.where("admin_ingestion.processing_step = ?", params[:step])
    end

    # Filter by worthy status (XPost.garrylist_worthy is the classifier
    # signal — kept on XPost because it's pre-pipeline and newsroom-agnostic).
    if params[:worthy].present?
      case params[:worthy]
      when "true" then x_posts = x_posts.worthy
      when "false" then x_posts = x_posts.not_worthy
      when "nil" then x_posts = x_posts.unclear
      end
    end

    # Filter by has_post (reads the GL ingestion's post_id).
    if params[:has_post].present?
      x_posts = if params[:has_post] == "true"
        x_posts.where.not("admin_ingestion.post_id" => nil)
      else
        x_posts.where("admin_ingestion.post_id" => nil)
      end
    end

    # Filter by tweet type (check both FK columns and raw_api_response JSON)
    case params[:tweet_type]
    when "repost"
      x_posts = x_posts.where("reposted_id IS NOT NULL OR raw_api_response->'referenced_tweets' @> ?", '[{"type":"retweeted"}]')
    when "quote"
      x_posts = x_posts.where("quoted_id IS NOT NULL OR raw_api_response->'referenced_tweets' @> ?", '[{"type":"quoted"}]')
    when "reply"
      x_posts = x_posts.where("in_reply_to_id IS NOT NULL OR raw_api_response->'referenced_tweets' @> ?", '[{"type":"replied_to"}]')
    when "original"
      x_posts = x_posts.where(reposted_id: nil, quoted_id: nil, in_reply_to_id: nil)
                       .where("NOT (raw_api_response->'referenced_tweets' @> ? OR raw_api_response->'referenced_tweets' @> ? OR raw_api_response->'referenced_tweets' @> ?)",
                              '[{"type":"retweeted"}]', '[{"type":"quoted"}]', '[{"type":"replied_to"}]')
    end

    @pagy, @x_posts = pagy(x_posts, limit: 30)

    # Stats for sidebar — count by GL ingestion's processing_step.
    @step_counts = XPostIngestion
      .where(newsroom_id: @admin_newsroom.id)
      .group(:processing_step)
      .count
  end

  def show
    @x_post = XPost.includes(:content_source, :x_account).find(params[:id])
    @logs = IngestLog.where(x_post: @x_post).order(:created_at).limit(100)
    @ingestion = @x_post.ingestions.find_or_initialize_by(newsroom: @admin_newsroom)
    @bundle = @ingestion.content_bundle
    @source = @x_post.content_source
    @media = @source&.content_media || []
    @post = @ingestion.post
  end

  def reprocess
    @x_post = XPost.find(params[:id])
    ingestion = @x_post.ingestions.find_or_create_by!(newsroom: @admin_newsroom)
    ingestion.update!(processing_step: :pending, processing_error: nil, processing_attempted_at: nil)
    concurrency_key = "#{@admin_newsroom.id}:#{@x_post.conversation_id || @x_post.tweet_id}"
    ProcessJob.perform_later(@x_post.id, concurrency_key, { newsroom_id: @admin_newsroom.id })
    redirect_back fallback_location: admin_x_post_path(@x_post), notice: "Reprocessing queued"
  end

  def resync
    @x_post = XPost.find(params[:id])
    bundle = @x_post.ingestions.find_by(newsroom: @admin_newsroom)&.content_bundle

    unless bundle
      redirect_back fallback_location: admin_x_posts_path, alert: "XPost has no bundle to resync"
      return
    end

    BundleResyncJob.perform_later(bundle.id)
    redirect_back fallback_location: admin_x_posts_path, notice: "Bundle resync queued for XPost ##{@x_post.id}"
  end

  def reingest
    @x_post = XPost.find(params[:id])
    post = @x_post.ingestions.find_by(newsroom: @admin_newsroom)&.post

    unless post
      redirect_back fallback_location: admin_x_posts_path, alert: "XPost has no post to reingest"
      return
    end

    PostReingestJob.perform_later(post.id, thinking_mode: PostReingestJob.thinking_mode_for(post))
    redirect_back fallback_location: admin_x_posts_path, notice: "Post reingest queued for XPost ##{@x_post.id}"
  end

  def force_ingest
    @x_post = XPost.find(params[:id])

    # If it was marked not worthy, override to worthy. garrylist_worthy
    # is the classifier signal on XPost — pre-pipeline, newsroom-agnostic.
    if @x_post.garrylist_worthy == false
      @x_post.update!(
        garrylist_worthy: true,
        classification_reasoning: "#{@x_post.classification_reasoning} [ADMIN OVERRIDE]"
      )
    end

    # Reset the GL ingestion row to pending and clear errors.
    ingestion = @x_post.ingestions.find_or_create_by!(newsroom: @admin_newsroom)
    ingestion.update!(
      processing_step: :pending,
      processing_error: nil,
      processing_attempted_at: Time.current
    )

    # Queue for processing WITH force=true to bypass author check.
    # This allows admin to process any tweet, not just Garry's.
    concurrency_key = "#{@admin_newsroom.id}:#{@x_post.conversation_id || @x_post.tweet_id}"
    ProcessJob.perform_later(
      @x_post.id, concurrency_key,
      { verbose: true, force: true, newsroom_id: @admin_newsroom.id }
    )

    redirect_back fallback_location: admin_x_posts_path,
      notice: "ProcessJob queued for XPost ##{@x_post.id} (force=true)"
  end

  private

  def set_admin_newsroom
    @admin_newsroom = Newsroom.default
  end
end
