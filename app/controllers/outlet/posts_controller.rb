class Outlet::PostsController < Outlet::BaseController
  allow_unauthenticated_access only: [:index, :show, :feed]
  skip_before_action :enforce_gate, only: [:show, :feed]
  before_action :require_admin, only: [:drafts]
  after_action :track_pageview, only: :show

  def index
    posts = Post.for_outlet.published.newest_first

    # Filter by channel if specified
    if params[:channel].present?
      @channel = Channel.for_outlet.find_by(name: params[:channel])
      if @channel
        channel_post_ids = Post.for_outlet.joins(:channels).where(channels: { name: params[:channel] }).select(:id)
        posts = posts.where(id: channel_post_ids)
      end
    end

    posts = posts.includes(:author, :channels, :featured_content_media, :rich_text_content, post_authors: :user)

    @pagy, @posts = pagy(posts, limit: 10)
  end

  def drafts
    posts = Post.for_outlet.pending_review.newest_first.includes(:author, :channels, :featured_content_media, post_authors: :user)

    @pagy, @posts = pagy(posts, limit: 20)
  end

  def feed
    respond_to do |format|
      format.rss do
        cached = Rails.cache.fetch(feed_cache_key) do
          @posts = Post.for_outlet.feed_eligible.newest_first.includes(:author, :primary_permaslug, :featured_content_media, post_authors: :user).limit(25)
          render_to_string(layout: false)
        end
        render plain: cached, content_type: "application/rss+xml"
      end
    end
  end

  def show
    # Newsroom-scoped lookup: `newsroom.posts.find_by_slug_or_permaslug` will
    # not return a post belonging to another newsroom, even via permaslug
    # history. This includes admins — an admin reaching cross-outlet content
    # from the wrong public URL (e.g., GL admin clicking an RA link while on
    # the GL host) would otherwise see RA content rendered with GL chrome.
    # Admins viewing a post on a different newsroom navigate via that
    # newsroom's admin UI, not via the public /posts URL on the wrong host.
    @post = Current.outlet.newsroom.posts.find_by_slug_or_permaslug(params[:id])
    ActiveRecord::Associations::Preloader.new(
      records: [@post].compact,
      associations: [:featured_content_media, :channels, { post_authors: :user }]
    ).call

    # 404 if not found or unauthorized
    # published and hidden posts are publicly accessible by URL
    # draft, archived, rejected only accessible by admins
    if @post.nil?
      raise ActiveRecord::RecordNotFound, "Post not found"
    elsif !@post.published? && !@post.hidden? && !current_user&.admin?
      raise ActiveRecord::RecordNotFound, "Post not found"
    end

    # Redirect old slugs to the primary/canonical slug (301 permanent).
    # Preserve `from_review` so the flash hook below still fires on the
    # canonical URL (otherwise reviewers hitting a stale slug after a publish
    # lose the explanatory flash on the 301 hop).
    if params[:id] != @post.slug
      redirect_params = { from_review: params[:from_review] }.compact_blank
      redirect_to post_path(@post.slug, **redirect_params), status: :moved_permanently
      return
    end

    # Surface a one-shot flash when arriving from a stale draft-review link.
    # `flash.now` because the redirect from DraftReviewsController already
    # consumed its own request; we want the message on this render only and
    # not carried into the user's next navigation.
    if params[:from_review] == "1"
      flash.now[:notice] = "This post was published since you got the review link. Here's the post."
    end

    if current_user&.admin?
      # Admin: full fresh render (admin bar + all content)
      preload_associations
      @comments = @post.comments.top_level.visible_to(current_user).includes(:moderated_by, user: { avatar_attachment: :blob }, replies: [:moderated_by, { user: { avatar_attachment: :blob } }]).recent
      @comment = Comment.new
      @subscribed = current_user.comment_notifications

      # Engagement data for admin-only card below article
      @article_views = @post.article_views
        .where("duration_seconds >= ?", 10)
        .includes(user: :membership)
        .order(duration_seconds: :desc)
        .limit(20)
      @engagement_stats = {
        total_views: @post.view_count,
        unique_readers: @post.article_views.select(:user_id).distinct.count,
        engaged_readers: @post.article_views.fully_read.select(:user_id).distinct.count,
        median_read_time: @post.median_time_on_page
      }

      # Draft review comments visible to admins above article
      if @post.draft?
        @draft_overall_comments = @post.draft_comments.overall.oldest_first.includes(:user).load
      end
    else
      # Everyone else (anonymous + members): cached post content
      cache_hit = true
      @show_cached = Rails.cache.fetch(Post.show_cache_key(@post.slug)) do
        cache_hit = false
        preload_associations
        render_to_string(partial: "posts/show_body")
      end
      Rails.logger.info "[CACHE] Post show '#{@post.slug}' #{cache_hit ? 'HIT' : 'MISS'}"
      # Comments always loaded fresh (outside cache)
      @comments = @post.comments.top_level.visible_to(current_user).includes(user: { avatar_attachment: :blob }, replies: { user: { avatar_attachment: :blob } }).recent
      @comment = Comment.new if current_user&.member?
      @subscribed = current_user&.comment_notifications != false
    end
  end

  private

  def feed_cache_key
    Outlets::PageCache.read_key(:feed)
  end

  # Record a pageview after a successful public post render. Excludes 301
  # redirects, 404s, and admin-only drafts/archived/rejected views so the
  # count reflects actual content consumption.
  def track_pageview
    return unless response.successful?
    return unless @post&.published? || @post&.hidden?
    ahoy.track("$pageview", slug: @post.slug)
  end

  def preload_associations
    ActiveRecord::Associations::Preloader.new(
      records: [@post],
      associations: [
        :channels,
        { featured_content_media: :content_source },
        { content_bundle: { content_bundle_items: :content_source } },
        { associated_bundles: { content_bundle_items: :content_source } },
        { post_authors: :user },
        { article_idea: :user }
      ]
    ).call
  end
end
