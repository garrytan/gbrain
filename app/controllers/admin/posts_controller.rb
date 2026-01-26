class Admin::PostsController < Admin::BaseController
  before_action :set_post, only: [:show, :edit, :update, :destroy, :approve, :reject, :regenerate]

  def index
    posts = Post.newest_first.includes(:author)
    @page = (params[:page] || 1).to_i
    @per_page = 20
    @total_count = posts.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @posts = posts.offset((@page - 1) * @per_page).limit(@per_page)
  end

  def pending
    @posts = Post.pending_review.newest_first.includes(:content_bundle, :channels)
  end

  def show
  end

  def new
    @post = Post.new
  end

  def create
    @post = Post.new(post_params)
    @post.author = current_user

    if @post.save
      redirect_to admin_post_path(@post), notice: "Post created successfully."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit
  end

  def update
    update_params = post_params

    # Merge structured_content to preserve related_links
    if update_params[:structured_content].present?
      merged_content = @post.structured_content.merge(update_params[:structured_content].to_h)
      update_params[:structured_content] = merged_content
    end

    if @post.update(update_params)
      @post.update!(generation_status: "edited") if @post.generation_status_generated?
      redirect_to admin_post_path(@post), notice: "Post updated successfully."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @post.destroy
    redirect_to admin_posts_path(page: params[:page]), notice: "Post deleted successfully."
  end

  def approve
    @post.update!(
      status: "published",
      published_at: Time.current,
      approved_at: Time.current,
      approved_by: current_user
    )
    redirect_back fallback_location: pending_admin_posts_path, notice: "Post published!"
  end

  def reject
    @post.update!(status: "archived")
    redirect_back fallback_location: pending_admin_posts_path, notice: "Post archived"
  end

  def regenerate
    if @post.content_bundle.present?
      bundle = @post.content_bundle
      @post.destroy!

      # Run synchronously so we can redirect to the new post
      new_post = PostGenerationService.new(bundle).generate!

      if new_post
        redirect_to post_path(new_post), notice: "Post regenerated successfully"
      else
        redirect_to pending_admin_posts_path, alert: "Regeneration failed - bundle may be too old"
      end
    else
      redirect_to edit_admin_post_path(@post), alert: "Cannot regenerate manual posts"
    end
  rescue => e
    Rails.logger.error("[Regenerate] Error: #{e.message}")
    redirect_to pending_admin_posts_path, alert: "Regeneration failed: #{e.message.truncate(100)}"
  end

  private

  def set_post
    @post = Post.find_by(id: params[:id]) || Post.find_by!(slug: params[:id])
  end

  def post_params
    params.require(:post).permit(
      :title, :subtitle, :slug, :content, :visibility, :status,
      :featured_image, :image_caption, :display_date, :published_at,
      channel_ids: [],
      structured_content: [:tldr, :body, call_to_action: [:type, :text, :url, :deadline]]
    )
  end
end
