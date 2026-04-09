class Admin::StoriesController < Admin::BaseController
  include GenerationStalenessDetector

  after_action :bust_nav_cache, only: %i[publish archive unarchive promote]
  before_action :set_story, only: [
    :show, :edit, :update, :destroy,
    :publish, :archive, :unarchive, :promote,
    :pin, :unpin, :pinned_positions,
    :regenerate, :generation_status,
    :add_post, :remove_post,
    :set_representative, :merge,
    :scan_channels, :scan_story, :scan_status,
    :create_post_from_cluster
  ]

  def index
    @tab = params[:tab] || "published"
    @stories = case @tab
    when "draft" then Story.draft
    when "on_deck" then Story.on_deck
    when "archived" then Story.archived
    else Story.published
    end

    @stories = @stories.by_latest.includes(:channels, :posts)

    @tab_counts = {
      published: Story.published.count,
      draft: Story.draft.count,
      on_deck: Story.on_deck.count,
      archived: Story.archived.count
    }
    @admin_edited_count = Story.active.where.not(admin_edited_at: nil).count

    # Story Finder badges: "Developing" (80+ cluster in last 3 days) / "Stale" (no scan in 7+ days)
    story_ids = @stories.map(&:id)
    @developing_story_ids = NewsScanCluster.where(story_id: story_ids)
      .where("worthiness_score >= 80")
      .where("created_at > ?", 3.days.ago)
      .distinct.pluck(:story_id).to_set
    @stale_story_ids = NewsScan.complete.where(story_id: story_ids)
      .group(:story_id)
      .having("MAX(completed_at) < ?", 7.days.ago)
      .pluck(:story_id).to_set
  end

  def show
    @posts = @story.posts.includes(:channels, :featured_content_media).order(display_date: :desc)
    @story_posts_by_post_id = @story.story_posts.index_by(&:post_id)
    @merge_candidates = Story.active.where.not(id: @story.id).by_latest
    load_suggested_posts
    load_story_finder
  end

  def new
    @story = Story.new(status: "draft")
  end

  def create
    @story = Story.new(story_params.merge(status: "draft", newsroom: Current.newsroom))
    if @story.save
      mark_admin_edited!
      redirect_to admin_story_path(@story), notice: "Story created."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit
  end

  def update
    @story.assign_attributes(story_params)
    if @story.title_changed? || @story.tldr_changed?
      @story.admin_edited_at = Time.current
    end
    if @story.save
      redirect_to admin_story_path(@story), notice: "Story updated."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @story.destroy!
    redirect_to admin_stories_path, notice: "Story deleted."
  end

  # ─────────────────────────────────────────────────────────
  # Status Actions
  # ─────────────────────────────────────────────────────────

  def publish
    @story.publish!
    redirect_back fallback_location: admin_story_path(@story), notice: "Published \"#{@story.title.truncate(30)}\"."
  end

  def archive
    @story.archive!
    redirect_back fallback_location: admin_story_path(@story), notice: "Archived \"#{@story.title.truncate(30)}\"."
  end

  def unarchive
    @story.unarchive!
    redirect_back fallback_location: admin_story_path(@story), notice: "Moved \"#{@story.title.truncate(30)}\" back to draft."
  end

  def promote
    @story.publish!
    @story.update!(generation_status: "generating", generation_started_at: Time.current)
    StoryRegenerationJob.perform_later(@story.id)
    redirect_back fallback_location: admin_story_path(@story), notice: "Promoted \"#{@story.title.truncate(30)}\" to published. Regeneration started."
  end

  # ─────────────────────────────────────────────────────────
  # Pin/Unpin
  # ─────────────────────────────────────────────────────────

  def pin
    position = params[:position].to_i
    position = 1 if position < 1 || position > 5

    @story.pin_to_position!(position)
    notice = "Pinned \"#{@story.title.truncate(30)}\" to #{@story.pinned_position_name}"
    respond_to do |format|
      format.json { render json: { pinned_position: @story.pinned_position, position_name: @story.pinned_position_name, notice: notice } }
      format.html { redirect_back fallback_location: admin_story_path(@story), notice: notice }
    end
  end

  def unpin
    @story.unpin!
    notice = "Unpinned \"#{@story.title.truncate(30)}\""
    respond_to do |format|
      format.json { render json: { pinned_position: nil, notice: notice } }
      format.html { redirect_back fallback_location: admin_story_path(@story), notice: notice }
    end
  end

  def pinned_positions
    occupied = PagePosition.where(page: "homepage").includes(:positionable).index_by(&:position)

    positions_data = PagePosition.positions_for("homepage").map do |pos, name|
      pp = occupied[pos]
      item = pp&.positionable
      {
        position: pos,
        name: name,
        post: item ? { id: item.id, title: item.try(:title)&.truncate(40), type: item.class.name } : nil,
        is_current: item == @story
      }
    end

    render json: {
      positions: positions_data,
      post_pinned_position: @story.pinned_position
    }
  end

  # ─────────────────────────────────────────────────────────
  # Regenerate / Reingest
  # ─────────────────────────────────────────────────────────

  def regenerate
    @story.update(revision_instructions: params[:revision_instructions]) if params[:revision_instructions].present?
    @story.update!(generation_status: "generating", generation_started_at: Time.current)
    mark_admin_edited!
    StoryRegenerationJob.perform_later(@story.id, revision_instructions: @story.revision_instructions)
    respond_to do |format|
      format.json { render json: { status: "generating" } }
      format.html { redirect_back fallback_location: admin_story_path(@story), notice: "Regeneration started." }
    end
  end

  def generation_status
    clear_stale_generation!(@story, timeout: 10.minutes, started_field: :generation_started_at)

    render json: {
      status: @story.generation_status,
      generated_at: @story.generated_at&.iso8601,
      title: @story.title,
      tldr: @story.tldr,
      commentaries_count: @story.story_posts.where.not(commentary: nil).count
    }
  end

  def reingest_all
    revision_instructions = params[:revision_instructions].presence
    StoryReingestJob.perform_later(revision_instructions: revision_instructions)
    redirect_to admin_stories_path, notice: "Re-clustering all stories#{revision_instructions ? ' with instructions' : ''}."
  end

  # ─────────────────────────────────────────────────────────
  # Post Management
  # ─────────────────────────────────────────────────────────

  def add_post
    post = Post.find(params[:post_id])
    raise ActiveRecord::RecordNotFound, "Post not found" unless posts_scope.exists?(id: post.id)
    @story.add_post!(post)
    mark_admin_edited!

    notice = "Added \"#{post.title.truncate(30)}\" to story."
    notice += " Warning: Story has fewer than 3 posts." if @story.post_count < 3

    respond_to do |format|
      format.html { redirect_to admin_story_path(@story), notice: notice }
    end
  end

  def remove_post
    post = Post.find(params[:post_id])
    raise ActiveRecord::RecordNotFound, "Post not found" unless posts_scope.exists?(id: post.id)
    @story.remove_post!(post)
    mark_admin_edited!
    @story.update!(excluded_post_ids: (@story.excluded_post_ids || []) | [post.id])

    notice = "Removed \"#{post.title.truncate(30)}\" from story."
    notice += " Warning: Story has fewer than 3 posts." if @story.post_count < 3

    respond_to do |format|
      format.html { redirect_to admin_story_path(@story), notice: notice }
    end
  end

  def set_representative
    post = Post.find(params[:post_id])
    raise ActiveRecord::RecordNotFound, "Post not found" unless posts_scope.exists?(id: post.id)
    @story.update!(representative_post: post)
    mark_admin_edited!
    redirect_to admin_story_path(@story), notice: "Set \"#{post.title.truncate(30)}\" as primary post."
  end

  # ─────────────────────────────────────────────────────────
  # Merge
  # ─────────────────────────────────────────────────────────

  def merge
    source = Story.find(params[:source_story_id])
    @story.merge_from!(source)
    mark_admin_edited!
    redirect_to admin_story_path(@story), notice: "Merged \"#{source.title.truncate(30)}\" into this story. Source archived."
  end

  # ─────────────────────────────────────────────────────────
  # Story Finder: Scan + Status
  # ─────────────────────────────────────────────────────────

  def scan_channels
    channel_ids = @story.channels.pluck(:id)
    if channel_ids.empty?
      redirect_to admin_story_path(@story), alert: "No channels assigned to this story."
      return
    end

    channel_ids.each do |channel_id|
      scan = NewsScan.create!
      NewsScanChannelJob.perform_later(scan.id, channel_id)
    end

    redirect_to admin_story_path(@story), notice: "Scanning #{channel_ids.length} channels..."
  end

  def scan_story
    scan = NewsScan.create!(story: @story)
    StoryNewsScanSingleJob.perform_later(scan.id, @story.id)
    redirect_to admin_story_path(@story), notice: "Scanning for articles about \"#{@story.title.truncate(30)}\"..."
  end

  def scan_status
    active = NewsScan.where(story: @story).where(status: %w[pending searching clustering]).count

    if active > 0
      render json: { status: "scanning", active_count: active }
    elsif (failed = NewsScan.where(story: @story, status: "failed").where("updated_at > ?", 1.hour.ago).last)
      render json: { status: "failed", error_message: failed.error_message }
    else
      render json: { status: "complete" }
    end
  end

  def create_post_from_cluster
    cluster = NewsScanCluster.find(params[:cluster_id])
    unless cluster.story_id == @story.id || @story.channel_ids.include?(cluster.channel_id)
      raise ActiveRecord::RecordNotFound
    end

    # Build prompt from cluster evidence
    urls = Array(cluster.evidence_preview).filter_map { |e| e["url"] || e[:url] }
    prompt_parts = ["Write about: #{cluster.headline}"]
    prompt_parts << "Editorial direction: #{cluster.editorial_brief}" if cluster.editorial_brief.present?
    prompt_parts << "Key context: #{cluster.why_interesting}" if cluster.why_interesting.present?
    prompt_parts.concat(urls)

    post = PostCreationService.new(
      prompt: prompt_parts.join("\n\n"),
      author: current_user
    ).create!

    @story.add_post!(post)
    redirect_to edit_admin_post_path(post), notice: "Draft created from \"#{cluster.headline.truncate(30)}\" and linked to story."
  rescue ActiveRecord::RecordNotFound
    redirect_to admin_story_path(@story), alert: "Cluster not found."
  end

  private

  def set_story
    @story = Story.find(params[:id])
  end

  def mark_admin_edited!
    @story.update_column(:admin_edited_at, Time.current)
  end

  def story_params
    params.require(:story).permit(:title, :tldr, :revision_instructions)
  end

  def posts_scope
    scope = Post.where(newsroom: Current.newsroom)
    scope = scope.where(author: current_user) if current_newsroom_membership&.author?
    scope
  end

  # ─────────────────────────────────────────────────────────
  # Suggested Posts (embedding similarity)
  # ─────────────────────────────────────────────────────────

  def load_suggested_posts
    story_bundle_ids = @story.posts.where.not(content_bundle_id: nil).pluck(:content_bundle_id)
    embeddings = ContentBundle.where(id: story_bundle_ids).with_embedding.pluck(:embedding)

    if embeddings.any?
      centroid = compute_centroid(embeddings)

      orphan_bundle_ids = Post.published
        .where.not(id: StoryPost.select(:post_id))
        .where.not(content_bundle_id: nil)
        .pluck(:id, :content_bundle_id)

      return fallback_suggested_posts if orphan_bundle_ids.empty?

      bundle_to_post_id = orphan_bundle_ids.to_h { |pid, bid| [bid, pid] }

      similar_bundles = ContentBundle
        .where(id: bundle_to_post_id.keys)
        .with_embedding
        .nearest_neighbors(:embedding, centroid, distance: "cosine")
        .limit(15)

      bundle_distances = {}
      similar_bundles.each { |b| bundle_distances[b.id] = b.neighbor_distance }

      ranked_post_ids = similar_bundles.filter_map { |b| bundle_to_post_id[b.id] }
      posts_by_id = Post.where(id: ranked_post_ids)
        .includes(:channels, :featured_content_media)
        .index_by(&:id)

      @suggested_posts = ranked_post_ids.filter_map { |pid| posts_by_id[pid] }
      @relevance_scores = {}
      @suggested_posts.each do |post|
        dist = bundle_distances[post.content_bundle_id]
        @relevance_scores[post.id] = ((1.0 - dist) * 100).round(0) if dist
      end
    else
      fallback_suggested_posts
    end
  end

  def fallback_suggested_posts
    @suggested_posts = Post.published
      .where.not(id: StoryPost.select(:post_id))
      .includes(:channels, :featured_content_media)
      .newest_first.limit(15)
    @relevance_scores = {}
  end

  def compute_centroid(embeddings)
    dimension = embeddings.first.size
    centroid = Array.new(dimension, 0.0)
    embeddings.each do |emb|
      emb.each_with_index { |v, i| centroid[i] += v }
    end
    centroid.map! { |v| v / embeddings.size }
  end

  # Load Story Finder clusters, preferring story-targeted scans over channel fallback.
  #
  #   Story-targeted scans exist? → show those (scored by story relevance)
  #   Otherwise → fall back to channel-wide scan results (generic scoring)
  #
  def load_story_finder
    @story_active_scans = NewsScan.where(story: @story).where(status: %w[pending searching clustering]).count

    # Prefer story-targeted scan results
    story_scans = NewsScan.complete.for_story(@story).recent.limit(5)
    if story_scans.any?
      @story_scan_source = :story
      @latest_story_scan = story_scans.first
      @story_clusters = NewsScanCluster
        .where(news_scan_id: story_scans.pluck(:id))
        .by_score
      return
    end

    # Fall back to channel-wide results
    @story_scan_source = :channel
    channel_ids = @story.channels.pluck(:id)
    if channel_ids.any?
      recent_scan_ids = NewsScan.complete.recent.limit(20).pluck(:id)
      if recent_scan_ids.any?
        @story_clusters = NewsScanCluster
          .where(news_scan_id: recent_scan_ids, channel_id: channel_ids)
          .by_score
          .includes(:channel)
      else
        @story_clusters = NewsScanCluster.none
      end
    else
      @story_clusters = NewsScanCluster.none
    end
  end
end
