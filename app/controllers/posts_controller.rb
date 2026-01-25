class PostsController < ApplicationController
  allow_unauthenticated_access

  def index
    posts = Post.published.order(Arel.sql("COALESCE(display_date, published_at) DESC")).includes(:author)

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
    # Admins can view any post, others can only view published
    @post = if current_user&.admin?
      Post.find_by!(slug: params[:id])
    else
      Post.published.find_by!(slug: params[:id])
    end

    unless @post.visible_to?(current_user)
      redirect_to verification_path, alert: "This post is only available to verified members."
      return
    end

    @comments = @post.comments.top_level.includes(:user, replies: :user).recent
    @comment = Comment.new
  end
end
