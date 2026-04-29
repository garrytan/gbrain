class Admin::XThreadsController < Admin::BaseController
  include GenerationStalenessDetector

  after_action :bust_nav_cache, only: %i[schedule unschedule post_now reset_to_draft]
  before_action :set_x_thread, only: [
    :show, :update, :destroy,
    :regenerate, :edit_tweet, :generation_status,
    :upload_media, :schedule, :unschedule, :post_now,
    :mine_atoms, :assemble, :reset_to_draft, :update_posting_mode, :retry_post
  ]

  def index
    threads = XThread.newest_first.includes(:post, :created_by)
    @pagy, @x_threads = pagy(threads, limit: 20)
  end

  def show
    respond_to do |format|
      format.html
      format.json { render_thread_json(@x_thread) }
    end
  end

  def create
    post = find_post_from_params
    return render json: { error: "Post not found" }, status: :not_found unless post

    target = params[:target_account] || "personal"

    x_thread = XThread.create!(
      post: post,
      created_by: current_user,
      tweets: [],
      direction: params[:direction],
      posting_mode: params[:posting_mode] || "auto",
      target_account: target,
      generation_status: "generating",
      generation_started_at: Time.current,
      writing_voice_id: params[:writing_voice_id].presence&.to_i
    )

    Rails.logger.info "[XThreads] Created thread #{x_thread.id} for Post##{post.id} targeting #{target}"

    # Auto-design: mine all atoms and assemble with Opus 4.6 + thinking
    XThreadAutoDesignJob.perform_later(x_thread.id, direction: params[:direction])

    respond_to do |format|
      format.json { render_thread_json(x_thread, status: :created) }
      format.html { redirect_to admin_x_thread_path(x_thread), notice: "Generating thread..." }
    end
  end

  # Quick-compose: generate a single tweet for a post using LLM, create an XThread.
  # Used by the "+ New Post" button in Thread Designer sidebar.
  def quick_compose
    post = find_post_from_params
    return render json: { error: "Post not found" }, status: :not_found unless post

    target = params[:target_account] || "personal"

    x_thread = XThread.create!(
      post: post,
      created_by: current_user,
      tweets: [],
      target_account: target,
      posting_mode: "single",
      auto_approve_post: !post.published?,
      generation_status: "generating",
      writing_voice_id: params[:writing_voice_id].presence&.to_i
    )

    compose_single_tweet!(x_thread)
    render_thread_json(x_thread, status: :created)
  rescue => e
    Rails.logger.error "[quick_compose] Failed for Post##{params[:post_id]}: #{e.class}: #{e.message}"
    Sentry.capture_exception(e) unless e.is_a?(JSON::ParserError)
    render json: { error: "Could not generate tweet. Try again or write one manually." }, status: :unprocessable_entity
  end

  # Auto-save from React (debounced PATCH)
  def update
    @x_thread.update!(x_thread_params)

    respond_to do |format|
      format.json { render_thread_json(@x_thread) }
    end
  end

  def destroy
    Rails.logger.info "[XThreads] Destroyed thread #{@x_thread.id} (post_id=#{@x_thread.post_id}, target=#{@x_thread.target_account}) by User##{current_user.id}"
    @x_thread.destroy!

    respond_to do |format|
      format.json { render json: { removed: true } }
      format.html { redirect_to admin_x_threads_path, notice: "Thread deleted" }
    end
  end

  # Full thread regeneration (Opus agentic for threads, Sonnet sync for single posts)
  def regenerate
    if @x_thread.single_mode?
      compose_single_tweet!(@x_thread)
    else
      @x_thread.update!(
        direction: params[:direction].presence || @x_thread.direction,
        generation_status: "generating",
        generation_started_at: Time.current
      )
      XThreadDesignJob.perform_later(@x_thread.id, direction: @x_thread.direction)
    end

    render_thread_json(@x_thread.reload)
  rescue => e
    Rails.logger.error "[regenerate] Failed for XThread##{@x_thread.id}: #{e.class}: #{e.message}"
    render json: { error: "Regeneration failed. Try again." }, status: :unprocessable_entity
  end

  # Single-tweet operations: regenerate, rewrite_to_fit, split
  def edit_tweet
    position = params[:position].to_i
    action = params[:action_type]

    service = XThreadEditService.new(@x_thread)

    case action
    when "regenerate"
      service.regenerate!(position: position)
    when "rewrite_to_fit"
      service.rewrite_to_fit!(position: position)
    when "split"
      service.split!(position: position)
    else
      return render json: { error: "Unknown action: #{action}" }, status: :unprocessable_entity
    end

    render_thread_json(@x_thread.reload)
  end

  # Poll endpoint for generation progress
  def generation_status
    clear_stale_generation!(@x_thread, timeout: 10.minutes, started_field: :generation_started_at)

    conn = current_user.social_connections.active.x.first
    render json: {
      generation_status: @x_thread.generation_status || "idle",
      thread: @x_thread.as_json_for_editor,
      x_connection: connection_status(conn)
    }
  end

  # Upload image for tweet media
  def upload_media
    unless params[:file].present?
      return render json: { error: "No file provided" }, status: :unprocessable_entity
    end

    file = params[:file]
    allowed = %w[image/jpeg image/png image/gif image/webp]
    unless allowed.include?(file.content_type)
      return render json: { error: "Invalid file type" }, status: :unprocessable_entity
    end

    cm = ContentMedia.create_from_upload!(
      file: file,
      uploaded_by: current_user.id,
      newsroom: Current.newsroom || Newsroom.default,
      title: file.original_filename,
      metadata: { "x_thread_id" => @x_thread.id }
    )
    cm.mark_complete!

    render json: {
      id: cm.id,
      url: cm.public_url,
      content_type: file.content_type
    }
  end

  def schedule
    time = Time.zone.parse(params[:scheduled_at])
    return render json: { error: "Invalid time" }, status: :unprocessable_entity unless time

    poster = resolve_poster(params[:post_as_user_id])
    @x_thread.update!(posted_by: poster)

    if @x_thread.scheduled?
      @x_thread.reschedule!(time)
    else
      @x_thread.schedule!(time)
    end
    render_thread_json(@x_thread)
  rescue ArgumentError => e
    render json: { error: e.message }, status: :unprocessable_entity
  end

  def unschedule
    @x_thread.unschedule!
    render_thread_json(@x_thread)
  end

  def post_now
    if @x_thread.manual_mode?
      return render json: { error: "Manual mode threads cannot be posted via API — copy and post manually" }, status: :unprocessable_entity
    end

    # Block org threads when org connection is missing or broken
    if @x_thread.org?
      org_conn = XThread.org_social_connection
      unless org_conn&.active? && (org_conn.access_token.present? || org_conn.refresh_token.present?)
        connect_url = garrys_list_org_url
        return render json: {
          error: "Cannot post to @garryslist — org X account is not connected or token is expired. Reconnect on the organization admin page.",
          connect_url: connect_url
        }, status: :unprocessable_entity
      end
    end

    poster = resolve_poster(params[:post_as_user_id])
    @x_thread.update!(posted_by: poster)
    @x_thread.post_now!
    XThreadPostJob.perform_later(@x_thread.id)

    # Cross-post to org account if requested (non-blocking — personal thread always posts)
    org_cross_post_error = nil
    if params[:also_post_to_org] && !@x_thread.org?
      org_conn = XThread.org_social_connection
      if org_conn&.active? && (org_conn.access_token.present? || org_conn.refresh_token.present?)
        # TODO: Org thread gets a verbatim copy of personal thread content.
        # Should regenerate with org-appropriate framing (remove @garrytan-specific
        # language, first-person references). Depends on per-account voice profiles.
        org_thread = XThread.create!(
          post: @x_thread.post,
          created_by: current_user,
          posted_by: current_user,
          tweets: @x_thread.tweets.deep_dup,
          target_account: "org",
          posting_mode: @x_thread.posting_mode,
          generation_status: "generated"
        )
        org_thread.post_now!
        XThreadPostJob.perform_later(org_thread.id)
      else
        org_cross_post_error = "Personal thread is posting, but org cross-post failed — org X account is not connected or token is expired."
      end
    end

    json = render_thread_json_hash(@x_thread.reload)
    json[:org_cross_post_error] = org_cross_post_error if org_cross_post_error
    render json: json, status: :ok
  rescue ArgumentError => e
    render json: { error: e.message }, status: :unprocessable_entity
  end

  def retry_post
    unless @x_thread.failed?
      return render json: { error: "Only failed threads can be retried" }, status: :unprocessable_entity
    end

    unless @x_thread.generated?
      return render json: { error: "Thread was not successfully generated — regenerate before retrying" }, status: :unprocessable_entity
    end

    poster = resolve_poster(params[:post_as_user_id])
    @x_thread.update!(posted_by: poster)
    @x_thread.retry!
    XThreadPostJob.perform_later(@x_thread.id)
    render_thread_json(@x_thread.reload)
  rescue ArgumentError => e
    render json: { error: e.message }, status: :unprocessable_entity
  end

  def reset_to_draft
    @x_thread.reset_to_draft!
    render_thread_json(@x_thread)
  end

  def update_posting_mode
    if @x_thread.posting? || @x_thread.posted?
      return render json: { error: "Cannot change posting mode on a #{@x_thread.status} thread" }, status: :unprocessable_entity
    end

    new_mode = params[:posting_mode]
    unless XThread::POSTING_MODES.include?(new_mode)
      return render json: { error: "Invalid posting mode: #{new_mode}" }, status: :unprocessable_entity
    end

    @x_thread.swap_posting_mode!(new_mode)

    # Model sets generation_status="generating" on cache miss.
    # Controller dispatches the actual generation.
    if @x_thread.generation_status == "generating"
      if @x_thread.single_mode?
        begin
          compose_single_tweet!(@x_thread)
        rescue => e
          Rails.logger.error "[update_posting_mode] compose_single_tweet! failed for XThread##{@x_thread.id}: #{e.class}: #{e.message}"
          @x_thread.update!(generation_status: "failed", last_error: e.message.truncate(2000))
          return render json: { error: "Mode switch failed. Try again." }, status: :unprocessable_entity
        end
      else
        XThreadAutoDesignJob.perform_later(@x_thread.id)
      end
    end

    render_thread_json(@x_thread.reload)
  end

  # Fetch quote tweet preview data for rich inline display
  #
  #   GET /admin/x_threads/quote_tweet_preview?url=https://x.com/user/status/123
  #     → { found: true, author_username, author_name, text, media_url, tweet_url }
  #     → { found: false } if unknown tweet
  #     → 422 if invalid URL format
  #
  def quote_tweet_preview
    url = params[:url].to_s
    tweet_id = url.match(%r{/status/(\d+)})&.[](1)
    return render json: { found: false, error: "Invalid URL" }, status: :unprocessable_entity unless tweet_id

    # Try local cache first, fall back to X API with 3s timeout
    x_post = XPost.find_by(tweet_id: tweet_id)
    unless x_post
      begin
        Timeout.timeout(3) { x_post = XPost.retrieve(tweet_id) }
      rescue Timeout::Error
        return render json: { found: false, error: "Fetch timed out" }
      end
    end

    return render json: { found: false } unless x_post

    # Resolve retweets to the original tweet (RTs add no commentary — show the real content)
    if x_post.repost? && x_post.reposted
      x_post = x_post.reposted
    end

    raw = x_post.raw_api_response || {}
    author = raw["author"] || {}
    media_url = raw.dig("_media_includes")&.first&.then { |m| m["url"] || m["preview_image_url"] }

    render json: {
      found: true,
      author_username: x_post.author_username,
      author_name: author["name"] || x_post.author_username,
      author_avatar_url: author["profile_image_url"],
      text: x_post.text&.truncate(300),
      media_url: media_url,
      tweet_url: x_post.tweet_url
    }
  end

  # Extract content atoms from the post's research data (cached 1 hour per post)
  def mine_atoms
    posting_mode = @x_thread.posting_mode || "auto"
    cache_key = "post_atoms/#{@x_thread.post_id}/v2/#{posting_mode}"
    atoms = Rails.cache.fetch(cache_key, expires_in: 1.hour) do
      service = ContentAtomMinerService.new(@x_thread.post)
      service.mine!(posting_mode: posting_mode)
    end

    render json: { atoms: atoms }
  rescue => e
    render json: { error: "Failed to mine atoms: #{e.message}" }, status: :unprocessable_entity
  end

  # Generate a thread from selected content atoms
  def assemble
    atoms = params[:atoms]
    return render json: { error: "No atoms provided" }, status: :unprocessable_entity if atoms.blank?

    @x_thread.update!(generation_status: "generating", generation_started_at: Time.current)

    # Run assembly in background job
    XThreadAssembleJob.perform_later(@x_thread.id, atoms: atoms.map(&:to_unsafe_h))

    render_thread_json(@x_thread.reload)
  end

  # JSON list of threads for a post (sidebar)
  def by_post
    post = Post.find_by(id: params[:post_id])
    return render json: { error: "Post not found" }, status: :not_found unless post

    threads = XThread.for_post(post.id).to_a
    conn = current_user.social_connections.active.personal.x.first
    org_conn = XThread.org_social_connection

    Rails.logger.info "[XThreads] by_post post_id=#{post.id} returned #{threads.length} threads"

    render json: {
      threads: threads.map(&:as_json_for_list),
      x_connection: connection_status(conn),
      org_connection: connection_status(org_conn, org: true),
      eligible_posters: eligible_posters
    }
  end

  # Renders the designer page for a post (no thread required)
  def designer
    @post = Post.find_by(id: params[:post_id])
    unless @post
      redirect_to admin_posts_path, alert: "Post not found"
      return
    end

    @initial_thread = if params[:thread_id].present?
      XThread.for_post(@post.id).find_by(id: params[:thread_id])
    else
      XThread.for_post(@post.id).first
    end

    render :show
  end

  private

  # Renders thread JSON with the current user's X connection status.
  # All JSON endpoints that return thread data should use this helper
  # so the React component always has fresh x_connection info.
  def render_thread_json(x_thread, status: :ok)
    render json: render_thread_json_hash(x_thread), status: status
  end

  # Builds the thread JSON hash without rendering — use when you need to
  # add extra fields (e.g. org_cross_post_error) before rendering.
  def render_thread_json_hash(x_thread)
    conn = current_user.social_connections.active.personal.x.first
    maybe_backfill_x_user_info(conn)
    org_conn = XThread.org_social_connection
    {
      thread: x_thread.as_json_for_editor,
      x_connection: connection_status(conn),
      org_connection: connection_status(org_conn, org: true),
      eligible_posters: eligible_posters
    }
  end

  # Lazy backfill: fetch verified_type for connections that predate the field.
  # Called once on page load (show/render_thread_json), NOT on polling endpoints.
  # Avoids blocking generation_status polls with slow X API calls.
  def maybe_backfill_x_user_info(conn)
    return unless conn&.active?
    return unless conn.x_verified_type.nil? && !conn.raw_data&.dig("user_info", "verified_type_fetched")

    token = conn.fresh_access_token!
    conn.backfill_x_user_info!(token) if token
  end

  def connection_status(conn, org: false)
    {
      connected: conn.present? && conn.active?,
      has_valid_token: conn.present? && (conn.access_token.present? || conn.refresh_token.present?),
      avatar_url: conn&.profile_image_url,
      username: conn&.username,
      display_name: conn&.display_name,
      char_limit: conn&.x_char_limit || 280,
      account_url: org ? garrys_list_org_url : "/account"
    }
  end

  # Resolve which user's X account to post from.
  # Returns current_user when no post_as_user_id is provided.
  def resolve_poster(user_id)
    return current_user if user_id.blank?

    user = User.find_by(id: user_id)
    unless user&.admin? && user.social_connections.active.personal.x.exists?
      raise ArgumentError, "User ##{user_id} is not an eligible poster"
    end
    user
  end

  # Admins with active personal X connections — for the "Post as" dropdown.
  def eligible_posters
    User.admins
      .joins(:social_connections)
      .merge(SocialConnection.active.personal.x)
      .includes(:social_connections)
      .distinct
      .filter_map do |u|
        conn = u.social_connections.active.personal.x.first
        next unless conn
        {
          id: u.id,
          name: u.name,
          username: conn.username,
          avatar_url: conn.profile_image_url
        }
      end
  end

  def garrys_list_org_url
    org = Organization.garrys_list
    org ? admin_organization_path(org) : "/account"
  end

  def set_x_thread
    @x_thread = XThread.find(params[:id])
  end

  # Synchronous single-tweet compose via Sonnet (~1-2s).
  # Used by quick_compose, regenerate (single mode), and update_posting_mode (→ single).
  def compose_single_tweet!(x_thread)
    max_text = x_thread.max_tweet_chars ? [x_thread.max_tweet_chars - 25, 50].max : nil
    tweet_text = XTweetComposerService.new(x_thread.post, max_text_chars: max_text,
      writing_voice_id: x_thread.writing_voice_id).compose!
    full_text = "#{tweet_text}\n\n#{x_thread.post.article_url}"
    x_thread.update!(
      tweets: [{ "position" => 0, "text" => full_text }],
      generation_status: "generated",
      generated_at: Time.current
    )
  end

  def x_thread_params
    permitted = params.require(:x_thread).permit(:direction, :posting_mode, :max_tweet_chars, :target_tweet_count, :writing_voice_id)
    # tweets is a JSONB array of hashes — can't use standard strong params
    if params[:x_thread][:tweets].present?
      permitted[:tweets] = params[:x_thread][:tweets].map do |tweet|
        tweet.permit(:position, :text, :quote_tweet_url, :card_url, :x_tweet_id, :posted_at, media_content_media_ids: []).to_h
      end
    end
    permitted
  end

  def find_post_from_params
    if params[:post_id].present?
      Post.find_by(id: params[:post_id])
    elsif params[:post_url].present?
      slug = params[:post_url].split("/").last
      Post.find_by_slug(slug) || Post.find_by(id: slug)
    end
  end
end
