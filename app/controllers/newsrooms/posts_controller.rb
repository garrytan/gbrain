class Newsrooms::PostsController < Newsrooms::BaseController
  include GenerationStalenessDetector
  include PostStaleJobDetection

  permit roles: [:admin]
  permit roles: [:editor, :admin], except: [:destroy]
  permit roles: [:author, :editor, :admin], only: [
    :index, :show, :pending, :archived, :rejected, :published, :generating_failed,
    :new, :create, :edit, :update
  ]

  layout -> { action_name == "edit" ? "newsrooms_post_editor" : "newsrooms" }
  after_action :bust_nav_cache, only: %i[destroy]

  before_action :set_post, only: [:show, :edit, :update, :destroy, :generation_status]
  before_action :load_bookmark_metadata, only: [:index, :pending, :archived, :rejected, :published, :show, :edit]
  before_action :set_conversation, only: [:edit]

  def index
    posts = posts_scope.newest_first.includes(:author, :channels, :page_positions, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
    @pagy, @posts = pagy(posts, limit: 20)
  end

  def pending
    posts = pending_filtered_posts
    @writer_x_account = (@author_filter || User.garry_tan)&.x_accounts&.active&.first
    @pagy, @posts = pagy(posts, limit: 20)

    # Preload merge group data for "Similar (N)" badges
    post_ids = @posts.map(&:id)
    @merge_groups_by_anchor = BundleMergeGroup.pending
      .where(anchor_post_id: post_ids)
      .includes(:bundle_merge_candidates)
      .index_by(&:anchor_post_id)
  end

  def archived
    posts = posts_scope.archived.newest_first.includes(:author, :channels, :page_positions, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
    @pagy, @posts = pagy(posts, limit: 20)
  end

  def rejected
    posts = posts_scope.rejected.newest_first.includes(:author, :channels, :content_bundle, :page_positions, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
    if params[:author_id].present?
      @author_filter = User.find_by(id: params[:author_id].to_i)
      posts = posts.where(author_id: @author_filter.id) if @author_filter
    end
    @pagy, @posts = pagy(posts, limit: 20)
  end

  def generating_failed
    posts = posts_scope.generating_or_failed.newest_first.includes(:author, :content_bundle, :channels, :page_positions, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
    @pagy, @posts = pagy(posts, limit: 20)

    # Auto-clear stale jobs so they show as "failed" with a Reingest button
    @posts.each { |post| clear_stale_async_job!(post) }

    # Preload the latest failed ProcessingRun error for each post
    @post_errors = ProcessingRun.where(post_id: @posts.map(&:id))
      .where(status: %w[failed timeout])
      .order(created_at: :desc)
      .select(:id, :post_id, :error_class, :error_message, :created_at)
      .group_by(&:post_id)
      .transform_values(&:first)
  end

  def published
    posts = posts_scope.publicly_accessible.newest_first.includes(:author, :channels, :page_positions, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
    @pagy, @posts = pagy(posts, limit: 20)
  end

  def show
    respond_to do |format|
      format.html { redirect_to newsrooms_post_preview_path(@newsroom, @post) }
      format.json { render json: { post: post_json(@post) } }
    end
  end

  def new
    # Hub page - just render links to /generation/new and /manual/new
  end

  def create
    create_params = post_params
    ordered_author_ids = create_params.delete(:ordered_author_ids)

    @post = Post.new(create_params)
    @post.author = current_user
    @post.newsroom = Current.newsroom

    if @post.save
      sync_post_authors(ordered_author_ids.presence || [current_user.id.to_s])
      redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Post created as draft."
    else
      load_new_post_data
      render :new, status: :unprocessable_entity
    end
  end

  def edit
    # Renders newsrooms/posts/edit.html.erb with Hotwire
  end

  def update
    update_params = post_params
    ordered_author_ids = update_params.delete(:ordered_author_ids)

    if update_params[:draft_reviewer_ids].is_a?(Array)
      update_params[:draft_reviewer_ids] = update_params[:draft_reviewer_ids]
        .reject(&:blank?)
        .map(&:to_i)
        .uniq
    end

    content_keys_present = update_params[:structured_content].present? ||
      update_params[:body].present? ||
      update_params[:tldr].present?

    if @post.content_locked? && content_keys_present
      respond_to do |format|
        format.json { render json: { error: "Cannot edit content while the writer job is running." }, status: :conflict }
        format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Cannot edit content while the writer job is running." }
      end
      return
    end

    if update_params[:structured_content].present?
      merged_content = (@post.structured_content || {}).merge(update_params[:structured_content].to_h)
      update_params[:structured_content] = merged_content
    end

    if @post.update(update_params)
      sync_post_authors(ordered_author_ids) if ordered_author_ids.present?

      content_changes = @post.saved_changes.keys & PostVersion::SNAPSHOT_FIELDS
      if content_changes.any?
        PostVersion.record_manual_edit!(@post, changed_fields: content_changes, user: current_user)
      end

      @post.update!(generation_status: "edited") if @post.generation_status_generated?

      if request.xhr?
        render json: { lock_version: @post.lock_version }, status: :ok
      else
        redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Post updated."
      end
    else
      if request.xhr?
        render json: { errors: @post.errors.full_messages }, status: :unprocessable_entity
      else
        render :edit, status: :unprocessable_entity
      end
    end
  rescue ActiveRecord::StaleObjectError
    @post.reload
    if request.xhr?
      render json: { error: "This post was modified since you loaded it. Please refresh and try again." }, status: :conflict
    else
      redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "This post was modified since you loaded it. Your changes were not saved."
    end
  end

  def destroy
    @post.destroy
    redirect_to newsrooms_posts_path(page: params[:page]), notice: "Post deleted successfully."
  end

  def generation_status
    render json: {
      status: @post.generation_status,
      title: @post.title,
      async_job_started_at: @post.async_job_started_at&.iso8601
    }
  end

  private

  def set_conversation
    return unless @post
    @conversation = ChatConversation.find_or_create_by!(
      user: current_user,
      context_type: "Post",
      context_id: @post.id,
    )
  end

  def post_params
    params.require(:post).permit(
      :title, :subtitle, :content, :visibility, :status,
      :image_caption, :featured_image_source_url, :display_date, :published_at,
      :lock_version,
      :tldr, :body,
      channel_ids: [],
      ordered_author_ids: [],
      draft_reviewer_ids: [],
      structured_content: [:tldr, :body, call_to_action: [:type, :text, :url, :deadline]]
    )
  end

  def sync_post_authors(author_ids)
    return if author_ids.blank?

    author_ids = author_ids.map(&:to_i).uniq
    return if author_ids.empty?

    @post.post_authors.destroy_all
    author_ids.each_with_index do |user_id, idx|
      @post.post_authors.create!(user_id: user_id, position: idx)
    end

    @post.update_column(:author_id, author_ids.first)
  end

  def load_bookmark_metadata
    @bookmark_folders = BookmarkFolder.order(:id).map { |f| { id: f.id, name: f.name } }
    @admin_users = User.admins.order(:name).map { |u| { id: u.id, name: u.name } }
  end

  def load_new_post_data
    @writing_voices = WritingVoice.where(status: :active).order(:name)
    @writing_contexts = WritingContext.order(:position)
    @eligible_users = User.eligible_for_byline
    @channels_by_type = Channel.active.ordered.group_by(&:channel_type)
  end

  def pending_filtered_posts
    posts = posts_scope.pending_review.or(posts_scope.scheduled).newest_first.includes(:author, :content_bundle, :channels, :page_positions, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)

    if params[:author_id].present?
      @author_filter = User.find_by(id: params[:author_id])
      posts = posts.where(author_id: @author_filter.id) if @author_filter
    end

    @tier_filter = params[:tier] if params[:tier].in?(%w[quick lfg mega lfg_mega revise])
    posts = posts.where(generation_tier: @tier_filter) if @tier_filter

    @bookmarked_filter = params[:bookmarked] == "1"
    if @bookmarked_filter
      @bookmark_folder_filter = params[:bookmark_folder_id].present? ? params[:bookmark_folder_id].to_i : nil
      if @bookmark_folder_filter
        posts = posts.where(id: PostNote.where(bookmark_folder_id: @bookmark_folder_filter).select(:post_id))
      else
        posts = posts.where(id: PostNote.select(:post_id))
      end
    end

    base = posts_scope.pending_review.or(posts_scope.scheduled)
    base = base.where(author_id: @author_filter.id) if @author_filter
    @filter_counts = base.group(:generation_tier).count
    @filter_counts["all"] = base.count
    @bookmarked_count = PostNote.where(post_id: base.select(:id)).select(:post_id).distinct.count
    @folder_counts = PostNote.where(post_id: base.select(:id)).where.not(bookmark_folder_id: nil).group(:bookmark_folder_id).count("DISTINCT post_id")
    @merged_count = base.joins(:content_bundle).where.not(content_bundles: { merged_into_id: nil }).count

    @merged_filter = params[:merged] == "1"
    if @merged_filter
      posts = posts.joins(:content_bundle).where.not(content_bundles: { merged_into_id: nil })
    end

    posts
  end

  def post_json(post)
    {
      id: post.id,
      title: post.title,
      status: post.status,
      tldr: post.tldr,
      published_at: post.published_at&.iso8601,
      channels: post.channels.map { |c| { id: c.id, name: c.name } },
      pinned: post.pinned?,
      pinned_position: post.pinned_position,
      pinned_position_name: post.pinned_position_name,
      view_count: post.view_count,
      view_count_7d: post.view_count_7d,
      bookmarked: post.post_notes.any?,
      my_bookmark: post.bookmarked_by?(current_user),
      edit_url: edit_newsrooms_post_path(@newsroom, post),
      view_url: post_path(post)
    }
  end
end
