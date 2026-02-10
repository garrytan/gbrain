class PostsController < ApplicationController
  allow_unauthenticated_access only: [:index, :show]
  skip_before_action :require_invite_or_login, only: [:show]
  before_action :require_admin, only: [:drafts]

  def index
    posts = Post.published.newest_first.includes(:author, :channels)

    # Filter by channel if specified
    if params[:channel].present?
      @channel = Channel.find_by(name: params[:channel])
      posts = posts.joins(:channels).where(channels: { name: params[:channel] }) if @channel
    end

    # All posts are now public — no members_only filtering

    @page = (params[:page] || 1).to_i
    @per_page = 10
    @total_count = posts.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @posts = posts.offset((@page - 1) * @per_page).limit(@per_page)
  end

  def drafts
    posts = Post.pending_review.newest_first.includes(:author, :channels)

    @page = (params[:page] || 1).to_i
    @per_page = 20
    @total_count = posts.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @posts = posts.offset((@page - 1) * @per_page).limit(@per_page)
  end

  def show
    # Find by slug or permaslug (supports old URLs after regeneration)
    @post = Post.find_by_slug_or_permaslug(params[:id])

    # Eager load associations to avoid N+1 queries in view
    if @post
      ActiveRecord::Associations::Preloader.new(
        records: [@post],
        associations: [
          { featured_content_media: :content_source },
          { content_bundle: { content_bundle_items: :content_source } },
          { associated_bundles: { content_bundle_items: :content_source } }
        ]
      ).call
    end

    # 404 if not found or unauthorized
    # published and hidden posts are publicly accessible by URL
    # draft, archived, rejected only accessible by admins
    if @post.nil?
      raise ActiveRecord::RecordNotFound, "Post not found"
    elsif !@post.published? && !@post.hidden? && !current_user&.admin?
      raise ActiveRecord::RecordNotFound, "Post not found"
    end

    # Redirect old slugs to the primary/canonical slug (301 permanent)
    if params[:id] != @post.slug
      redirect_to post_path(@post.slug), status: :moved_permanently
      return
    end

    # All posts are now public — no visibility gating

    @comments = @post.comments.top_level.includes(:user, replies: :user).recent
    @comment = Comment.new
  end
end
