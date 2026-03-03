class Writer::PostsController < Writer::BaseController
  before_action :set_post, only: [:show, :edit, :update, :approve, :reject]

  def index
    scope = current_user.posts.newest_first.includes(:channels, post_authors: :user)

    case params[:filter]
    when "pending"
      scope = scope.pending_review
    when "rejected"
      scope = scope.rejected
    when "published"
      scope = scope.publicly_accessible
    end

    @filter = params[:filter] || "pending"
    @pagy, @posts = pagy(scope, limit: 20)
    @counts = {
      pending: current_user.posts.pending_review.count,
      rejected: current_user.posts.rejected.count,
      published: current_user.posts.publicly_accessible.count
    }
    @writer_x_account = current_user.x_accounts.active.first
  end

  def show
  end

  def edit
  end

  def update
    if @post.update(post_params)
      redirect_to writer_post_path(@post), notice: "Post updated"
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def approve
    @post.update!(status: :pending_review)
    redirect_to writer_posts_path(filter: "pending"), notice: "Post submitted for review"
  end

  def reject
    @post.update!(status: :rejected)
    redirect_to writer_posts_path(filter: "rejected"), notice: "Post rejected"
  end

  def sync
    accounts = current_user.x_accounts.active
    if accounts.any?
      accounts.each { |xa| XIngestionJob.perform_later(xa.id) }
      redirect_to writer_posts_path, notice: "Sync started"
    else
      redirect_to writer_posts_path, alert: "No active X accounts linked to your profile"
    end
  end

  private

  def set_post
    @post = current_user.posts.find(params[:id])
  end

  def post_params
    params.require(:post).permit(:title, :subtitle)
  end
end
