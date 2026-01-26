class Admin::PostsController < Admin::BaseController
  before_action :set_post, only: [:show, :edit, :update, :destroy, :approve, :reject, :archive, :unreject, :regenerate, :reingest, :add_permaslug, :set_primary_permaslug, :destroy_permaslug]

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

  def archived
    @posts = Post.archived.newest_first.includes(:author)
  end

  def rejected
    @posts = Post.rejected.newest_first.includes(:author, :content_bundle)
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
    @post.reject!
    redirect_back fallback_location: pending_admin_posts_path, notice: "Post rejected"
  end

  def archive
    @post.archive!
    redirect_back fallback_location: admin_posts_path, notice: "Post archived"
  end

  def unreject
    @post.unreject!
    redirect_back fallback_location: rejected_admin_posts_path, notice: "Post moved back to drafts"
  end

  def regenerate
    unless @post.can_regenerate?
      redirect_to edit_admin_post_path(@post), alert: "Cannot regenerate manual posts"
      return
    end

    @post.regenerate!
    redirect_to edit_admin_post_path(@post), notice: "Post regenerated successfully"
  rescue => e
    Rails.logger.error("[Regenerate] Error: #{e.message}")
    redirect_to edit_admin_post_path(@post), alert: "Regeneration failed: #{e.message.truncate(100)}"
  end

  def reingest
    unless @post.can_regenerate?
      redirect_to edit_admin_post_path(@post), alert: "Cannot reingest manual posts"
      return
    end

    result = @post.reingest!(verbose: true)

    if result[:success]
      redirect_to edit_admin_post_path(@post), notice: "Content reingested and post regenerated successfully"
    else
      redirect_to edit_admin_post_path(@post), alert: "Reingest failed: #{result[:error]}"
    end
  rescue => e
    Rails.logger.error("[Reingest] Error: #{e.message}\n#{e.backtrace.first(5).join("\n")}")
    redirect_to edit_admin_post_path(@post), alert: "Reingest failed: #{e.message.truncate(100)}"
  end

  def add_permaslug
    slug = params[:slug].to_s.strip.parameterize
    if slug.blank?
      redirect_to edit_admin_post_path(@post), alert: "Slug cannot be blank"
      return
    end

    if Permaslug.exists?(slug: slug)
      redirect_to edit_admin_post_path(@post), alert: "Slug '#{slug}' is already taken"
      return
    end

    @post.permaslugs.create!(slug: slug, primary: false)
    redirect_to edit_admin_post_path(@post), notice: "Slug '#{slug}' added"
  rescue => e
    redirect_to edit_admin_post_path(@post), alert: "Failed to add slug: #{e.message}"
  end

  def set_primary_permaslug
    permaslug = @post.permaslugs.find(params[:permaslug_id])

    # Use update_slug! which handles the primary flag and post slug update
    @post.update_slug!(permaslug.slug)

    redirect_to edit_admin_post_path(@post), notice: "Primary slug set to '#{permaslug.slug}'"
  rescue ActiveRecord::RecordNotFound
    redirect_to edit_admin_post_path(@post), alert: "Slug not found"
  end

  def destroy_permaslug
    permaslug = @post.permaslugs.find(params[:permaslug_id])

    if permaslug.primary?
      redirect_to edit_admin_post_path(@post), alert: "Cannot delete the primary slug"
      return
    end

    permaslug.destroy!
    redirect_to edit_admin_post_path(@post), notice: "Slug '#{permaslug.slug}' deleted"
  rescue ActiveRecord::RecordNotFound
    redirect_to edit_admin_post_path(@post), alert: "Slug not found"
  end

  private

  def set_post
    @post = Post.find_by(id: params[:id]) || Post.find_by_slug_or_permaslug(params[:id])
    raise ActiveRecord::RecordNotFound, "Post not found" unless @post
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
