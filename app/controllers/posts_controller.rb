class PostsController < ApplicationController
  allow_unauthenticated_access

  def index
    posts = Post.published.newest_first.includes(:author)

    if params[:filter] == "members" && (current_user&.verified? || current_user&.admin?)
      posts = posts.members_only
    else
      posts = posts.public_posts unless current_user&.verified? || current_user&.admin?
    end

    @page = (params[:page] || 1).to_i
    @per_page = 10
    @total_count = posts.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @posts = posts.offset((@page - 1) * @per_page).limit(@per_page)
  end

  def show
    # Find by slug or permaslug (supports old URLs after regeneration)
    @post = Post.find_by_slug_or_permaslug(params[:id])

    # 404 if not found or unauthorized
    if @post.nil?
      raise ActiveRecord::RecordNotFound, "Post not found"
    elsif !@post.published? && !current_user&.admin?
      raise ActiveRecord::RecordNotFound, "Post not found"
    end

    # Redirect old slugs to the primary/canonical slug (301 permanent)
    if params[:id] != @post.slug
      redirect_to post_path(@post.slug), status: :moved_permanently
      return
    end

    unless @post.visible_to?(current_user)
      redirect_to verification_path, alert: "This post is only available to verified members."
      return
    end

    @comments = @post.comments.top_level.includes(:user, replies: :user).recent
    @comment = Comment.new
  end
end
