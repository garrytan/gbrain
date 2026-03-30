class Admin::PostsController < Admin::BaseController
  include GenerationStalenessDetector

  permit roles: [:admin]
  permit roles: [:editor, :admin], except: [:destroy]
  permit roles: [:author, :editor, :admin], only: [:index, :show, :pending, :archived, :rejected,
                                                    :published, :generating_failed, :create,
                                                    :generate_from_urls, :generation_status,
                                                    :pinned_positions, :bookmark, :unbookmark,
                                                    :update_bookmark, :media_status,
                                                    :concept_generation_status, :render_media_card,
                                                    :preview, :preview_fragment, :rendered_media, :caption_status,
                                                    :search_sources, :search_sources_status,
                                                    :review_link, :writer_chat, :fact_check]

  layout -> { action_name.in?(%w[edit update]) ? "post_editor" : "admin" }
  after_action :bust_nav_cache, only: %i[approve reject unreject reingest_all_failed]

  before_action :set_post, only: [:show, :edit, :update, :destroy, :approve, :reject, :archive, :unreject, :hide, :unhide, :pin, :unpin, :pinned_positions, :bookmark, :unbookmark, :update_bookmark, :regenerate, :reingest, :reclassify, :generation_status, :set_featured_media, :clear_featured_media, :add_permaslug, :set_primary_permaslug, :destroy_permaslug, :save_revision, :upload_media, :media_status, :generate_image_concepts, :concept_generation_status, :generate_image, :render_media_card, :preview, :rendered_media, :caption_status, :search_sources, :search_sources_status, :generate_fact_check, :fact_check, :apply_fact_check, :review_link, :writer_chat, :execute_writer_plan, :preview_fragment]
  before_action :load_bookmark_metadata, only: [:index, :pending, :archived, :rejected, :published, :show, :edit]

  def index
    posts = posts_scope.newest_first.includes(:author, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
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
    posts = posts_scope.archived.newest_first.includes(:author, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
    @pagy, @posts = pagy(posts, limit: 20)
  end

  def rejected
    posts = posts_scope.rejected.newest_first.includes(:author, :content_bundle, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
    if params[:author_id].present?
      @author_filter = User.find_by(id: params[:author_id].to_i)
      posts = posts.where(author_id: @author_filter.id) if @author_filter
    end
    @pagy, @posts = pagy(posts, limit: 20)
  end

  def generating_failed
    posts = posts_scope.generating_or_failed.newest_first.includes(:author, :content_bundle, :channels, :post_notes, post_authors: :user)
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
    posts = posts_scope.publicly_accessible.newest_first.includes(:author, :channels, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
    @pagy, @posts = pagy(posts, limit: 20)
  end

  def sync_garry
    @garry = XAccount.garry_account
    if @garry
      XIngestionJob.perform_later(@garry.id)
      respond_to do |format|
        format.turbo_stream
        format.html { redirect_back fallback_location: pending_admin_posts_path, notice: "Sync started for @garrytan" }
      end
    else
      respond_to do |format|
        format.turbo_stream { render turbo_stream: turbo_stream.update("sync-garry-container", "<span class='text-red-600 text-sm'>Garry's X account not found</span>") }
        format.html { redirect_back fallback_location: pending_admin_posts_path, alert: "Garry's X account not found" }
      end
    end
  end

  def sync_x_account
    user = User.find(params[:user_id])
    accounts = user.x_accounts.active
    if accounts.any?
      accounts.each { |xa| XIngestionJob.perform_later(xa.id) }
      redirect_back fallback_location: pending_admin_posts_path, notice: "Sync started for #{user.display_name}"
    else
      redirect_back fallback_location: pending_admin_posts_path, alert: "No active X accounts for #{user.display_name}"
    end
  rescue ActiveRecord::RecordNotFound
    redirect_back fallback_location: pending_admin_posts_path, alert: "User not found"
  end

  def show
    respond_to do |format|
      format.html
      format.json { render json: { post: post_json_full(@post) } }
    end
  end

  def reclassify
    ClassifyPostJob.perform_later(@post.id)

    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: turbo_stream.replace(
          "article_type_badge_#{@post.id}",
          html: '<div id="article_type_badge_' + @post.id.to_s + '" class="inline-flex items-center gap-1"><span class="badge badge-neutral animate-pulse">Classifying...</span></div>'
        )
      end
      format.html { redirect_back fallback_location: admin_post_path(@post), notice: "Reclassification started" }
    end
  end

  def reingest_all_failed
    # Reset and reingest all stuck/failed posts
    stuck_statuses = Post::STUCK_GENERATION_STATUSES + %w[failed]
    stuck_posts = Post.where(generation_status: stuck_statuses).where.not(content_bundle_id: nil)
    count = 0

    stuck_posts.find_each do |post|
      next unless post.can_regenerate?

      post.update!(
        generation_status: :reingesting,
        status: :draft,
        async_job_type: "reingesting",
        async_job_started_at: Time.current,
        display_date: Time.current
      )
      PostReingestJob.perform_later(post.id, thinking_mode: PostReingestJob.thinking_mode_for(post))
      count += 1
    end

    redirect_to generating_failed_admin_posts_path, notice: "Queued #{count} stuck/failed posts for reingest"
  end

  def new
    @post = Post.new(author: current_user)
    @writing_voices = WritingVoice.where(status: :active).order(:name)
    @writing_contexts = WritingContext.order(:position)
  end

  def create
    create_params = post_params
    ordered_author_ids = create_params.delete(:ordered_author_ids)

    @post = Post.new(create_params)
    @post.author = current_user
    @post.newsroom = Current.newsroom

    if @post.save
      sync_post_authors(ordered_author_ids.presence || [current_user.id.to_s])

      respond_to do |format|
        format.json do
          render json: {
            id: @post.id,
            edit_url: edit_admin_post_path(@post),
            upload_url: upload_media_admin_post_path(@post),
            status_url: media_status_admin_post_path(@post, media_id: "MEDIA_ID")
          }
        end
        format.html { redirect_to edit_admin_post_path(@post), notice: "Post created as draft." }
      end
    else
      respond_to do |format|
        format.json { render json: { errors: @post.errors.full_messages }, status: :unprocessable_entity }
        format.html { render :new, status: :unprocessable_entity }
      end
    end
  end

  def generate_from_urls
    outline_only = params[:outline_only] == "1"
    skip_discovery = params[:skip_discovery] == "1"
    tier = params[:tier].presence || "quick"
    voice = WritingVoice.find_by(id: params[:writing_voice_id]) if params[:writing_voice_id].present?
    writing_context = WritingContext.find_by(id: params[:writing_context_id]) if params[:writing_context_id].present?
    post = PostCreationService.new(
      prompt: params[:prompt].to_s, author: current_user, newsroom: Current.newsroom,
      outline_only: outline_only, writing_voice: voice, writing_context: writing_context,
      tier: tier, skip_discovery: skip_discovery
    ).create!
    respond_to do |format|
      format.html { redirect_to edit_admin_post_path(post), notice: "Generation started — you'll see progress below." }
      format.json { render json: { post_id: post.id, edit_url: edit_admin_post_url(post), title: post.title || "Untitled" } }
    end
  rescue ArgumentError => e
    respond_to do |format|
      format.html { redirect_back fallback_location: new_admin_post_path, alert: e.message }
      format.json { render json: { error: e.message }, status: :unprocessable_entity }
    end
  end

  def edit
    # Reload with eager loading to avoid N+1 queries in the edit view
    @post = Post.includes(
      :channels,
      :permaslugs,
      :draft_comments,
      :post_bundle_associations,
      associated_bundles: :content_bundle_items,
      post_authors: :user,
      content_bundle: {
        content_bundle_items: [],
        content_sources: [:content_media, linked_articles: :content_media]
      }
    ).find(@post.id)
    @processing_runs = @post.processing_runs.includes(:outcomes).order(created_at: :desc)
    @channels_by_type = Channel.active.ordered.group_by(&:channel_type)
    @eligible_users = User.eligible_for_byline
  end

  def update
    update_params = post_params
    ordered_author_ids = update_params.delete(:ordered_author_ids)

    # Convert draft_reviewer_ids from strings to integers
    if update_params[:draft_reviewer_ids].is_a?(Array)
      update_params[:draft_reviewer_ids] = update_params[:draft_reviewer_ids].map(&:to_i).uniq
    end

    # Block content edits while a writer job is actively modifying the post
    if @post.content_locked? && update_params[:structured_content].present?
      Rails.logger.info("[PostsController] Blocked content edit on Post##{@post.id} during #{@post.generation_status}")
      respond_to do |format|
        format.json { render json: { error: "Cannot edit content while the writer job is running." }, status: :conflict }
        format.html { redirect_to edit_admin_post_path(@post), alert: "Cannot edit content while the writer job is running. Please wait for it to finish." }
      end
      return
    end

    # Merge structured_content to preserve related_links
    if update_params[:structured_content].present?
      merged_content = @post.structured_content.merge(update_params[:structured_content].to_h)
      update_params[:structured_content] = merged_content
    end

    if @post.update(update_params)
      sync_post_authors(ordered_author_ids) if ordered_author_ids.present?

      # Record manual edit version BEFORE generation_status update resets saved_changes.
      content_changes = @post.saved_changes.keys & PostVersion::SNAPSHOT_FIELDS
      if content_changes.any?
        PostVersion.record_manual_edit!(
          @post,
          changed_fields: content_changes,
          user: current_user
        )
      end

      @post.update_column(:generation_status, "edited") if @post.generation_status_generated?

      # AJAX save from editor toolbar — return lock_version so JS can update the
      # hidden field; without this, the second save hits StaleObjectError because
      # the form still holds the pre-save lock_version.
      if request.xhr?
        @post.reload # Refresh lock_version after callbacks (with_lock, update_column, etc.)
        render json: { lock_version: @post.lock_version }, status: :ok
      else
        redirect_to edit_admin_post_path(@post), notice: "Post updated."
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
      redirect_to edit_admin_post_path(@post), alert: "This post was modified since you loaded it. Your changes were not saved. Please review the current version and try again."
    end
  end

  def preview
    @post_for_preview = @post
    @draft_comments = @post.draft_comments.oldest_first.includes(user: { avatar_attachment: :blob })
    render layout: "preview"
  end

  # Standalone post body fragment for embedding in Writer Chat iframe.
  # Returns _show_body partial with minimal layout (just CSS, no nav).
  def preview_fragment
    @post = @post.reload
    render partial: "posts/show_body", layout: false
  end

  def review_link
    unless @post.draft?
      return render json: { error: "Only draft posts can have review links" }, status: :unprocessable_entity
    end

    token = Post.generate_review_token(post_id: @post.id)
    Rails.logger.info "[DraftReview] Review link generated post=#{@post.id} by=#{current_user.id}"
    render json: { url: review_url(token) }
  end

  def rendered_media
    # Validate media belongs to post's bundle
    bundle = @post.content_bundle
    unless bundle
      return head :not_found
    end

    media = ContentMedia.includes(:content_source, file_attachment: :blob)
      .find_by(id: params[:media_id])

    unless media && bundle.content_sources.exists?(id: media.content_source_id)
      return head :not_found
    end

    is_featured = @post.featured_content_media_id == media.id
    render partial: "admin/posts/source_media", locals: { media: media, post: @post, is_featured: is_featured }
  end

  def destroy
    @post.destroy
    redirect_to admin_posts_path(page: params[:page]), notice: "Post deleted successfully."
  end

  def approve
    scheduled_time = params[:publish_at].present? ? Time.zone.parse(params[:publish_at]) : nil
    is_scheduled = scheduled_time && scheduled_time > Time.current + 1.minute

    @post.update!(
      status: is_scheduled ? "scheduled" : "published",
      publish_at: scheduled_time,
      published_at: is_scheduled ? nil : Time.current,
      approved_at: Time.current,
      approved_by: current_user
    )

    notice = is_scheduled ? "Scheduled for #{scheduled_time.strftime('%b %d at %l:%M %p')}" : "Post published!"

    respond_to do |format|
      format.json { render json: { removed: true, post: post_json(@post), scheduled: is_scheduled } }
      format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
      format.html { redirect_back fallback_location: pending_admin_posts_path, notice: notice }
    end
  end

  def reject
    @post.reject!
    respond_to do |format|
      format.json { render json: { removed: true, post: post_json(@post) } }
      format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
      format.html { redirect_back fallback_location: pending_admin_posts_path, notice: "Post rejected" }
    end
  end

  def archive
    @post.archive!
    respond_to do |format|
      format.json { render json: { removed: true, post: post_json(@post) } }
      format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
      format.html { redirect_back fallback_location: admin_posts_path, notice: "Post archived" }
    end
  end

  def unreject
    @post.unreject!
    respond_to do |format|
      format.json { render json: { removed: true, post: post_json(@post) } }
      format.turbo_stream { render turbo_stream: turbo_stream.remove("post_row_#{@post.id}") }
      format.html { redirect_back fallback_location: rejected_admin_posts_path, notice: "Post moved back to drafts" }
    end
  end

  def hide
    @post.hide!
    respond_to do |format|
      format.json { render json: { post: post_json(@post) } }
      format.turbo_stream
      format.html { redirect_back fallback_location: published_admin_posts_path, notice: "Post hidden from feeds" }
    end
  end

  def unhide
    @post.unhide!
    respond_to do |format|
      format.json { render json: { post: post_json(@post) } }
      format.turbo_stream
      format.html { redirect_back fallback_location: published_admin_posts_path, notice: "Post visible in feeds" }
    end
  end

  def pin
    position = params[:position].to_i
    position = 1 if position < 1 || position > 5

    @post.pin_to_position!(position)
    notice = "Pinned \"#{@post.title.truncate(30)}\" to #{@post.pinned_position_name}"
    respond_to do |format|
      format.json { render json: { post: post_json(@post), pinned_position: @post.pinned_position, position_name: @post.pinned_position_name, notice: notice } }
      format.turbo_stream
      format.html { redirect_back fallback_location: admin_posts_path, notice: notice }
    end
  end

  def unpin
    @post.unpin!
    notice = "Unpinned \"#{@post.title.truncate(30)}\""
    respond_to do |format|
      format.json { render json: { post: post_json(@post), pinned_position: nil, notice: notice } }
      format.turbo_stream
      format.html { redirect_back fallback_location: root_path, notice: notice }
    end
  end

  # Admin bookmarks (personal post annotations)
  def bookmark
    note = @post.post_notes.find_or_initialize_by(author: current_user)
    note.assign_attributes(bookmark_params)
    note.save!
    note.notify_folder_change!

    respond_to do |format|
      format.json { render json: { bookmarked: true, bookmark: bookmark_json(note), post: post_json(@post) } }
      format.html { redirect_back fallback_location: admin_posts_path, notice: "Bookmarked" }
    end
  rescue ActiveRecord::RecordInvalid => e
    respond_to do |format|
      format.json { render json: { errors: e.record.errors.full_messages }, status: :unprocessable_entity }
      format.html { redirect_back fallback_location: admin_posts_path, alert: e.record.errors.full_messages.join(", ") }
    end
  end

  def unbookmark
    @post.bookmark_for(current_user)&.destroy
    respond_to do |format|
      format.json { render json: { bookmarked: false, post: post_json(@post) } }
      format.html { redirect_back fallback_location: admin_posts_path, notice: "Unbookmarked" }
    end
  end

  def update_bookmark
    note = @post.bookmark_for(current_user)
    unless note
      respond_to do |format|
        format.json { render json: { error: "No bookmark found" }, status: :not_found }
        format.html { redirect_back fallback_location: admin_posts_path, alert: "No bookmark found" }
      end
      return
    end

    if params[:resolved] == true || params[:resolved] == "true"
      note.resolve!(by: current_user)
    elsif params[:resolved] == false || params[:resolved] == "false"
      note.unresolve!
    end
    note.assign_attributes(bookmark_params)
    note.save!
    note.notify_folder_change!

    respond_to do |format|
      format.json { render json: { bookmarked: true, bookmark: bookmark_json(note), post: post_json(@post) } }
      format.html { redirect_back fallback_location: admin_posts_path, notice: "Bookmark updated" }
    end
  rescue ActiveRecord::RecordInvalid => e
    respond_to do |format|
      format.json { render json: { errors: e.record.errors.full_messages }, status: :unprocessable_entity }
      format.html { redirect_back fallback_location: admin_posts_path, alert: e.record.errors.full_messages.join(", ") }
    end
  end

  # Returns current pinned positions for the flyout UI
  def pinned_positions
    occupied = PagePosition.where(page: "homepage").includes(:positionable).index_by(&:position)

    positions_data = PagePosition.positions_for("homepage").map do |pos, name|
      pp = occupied[pos]
      item = pp&.positionable
      {
        position: pos,
        name: name,
        post: item ? { id: item.id, title: item.try(:title)&.truncate(40), type: item.class.name } : nil,
        is_current: item == @post
      }
    end

    render json: {
      positions: positions_data,
      post_pinned_position: @post.pinned_position
    }
  end

  def regenerate
    enqueue_generation_job!(
      job_class: PostRegenerationJob,
      initial_status: :generating,
      async_type_prefix: "regenerating",
      async_type_lfg_mega: "lfg_mega_regen_a",
      notice: "Regeneration started..."
    ) do |updates|
      updates[:display_date] = Time.current if @post.draft?
    end
  end

  def reingest
    enqueue_generation_job!(
      job_class: PostReingestJob,
      initial_status: :reingesting,
      async_type_prefix: "reingesting",
      async_type_lfg_mega: "lfg_mega_reingest_a",
      notice: "Reingest started...",
      extra_status_fields: { status: :draft, display_date: Time.current }
    )
  end

  # Writer Chat: split-view editing interface
  # GET renders the view, POST creates/finds conversation and redirects to GET
  def writer_chat
    unless @post.structured_content.present?
      redirect_to edit_admin_post_path(@post), alert: "Post has no content yet — generate first."
      return
    end

    # Clear stale jobs so page doesn't load with stuck "Executing..." state
    clear_stale_async_job!(@post)

    # ?new=1 starts a fresh conversation (soft-deletes old one)
    if params[:new].present?
      old = ChatConversation.visible.find_by(user: current_user, context_type: "Post", context_id: @post.id)
      old&.soft_delete!
    end

    @conversation = ChatConversation.visible.find_or_create_by!(
      user: current_user,
      context_type: "Post",
      context_id: @post.id
    )

    @messages = @conversation.chat_messages.order(created_at: :asc).last(50)
    @messages_json = @messages.map do |msg|
      json = msg.as_json(only: %i[id role content created_at metadata])
      if msg.assistant?
        json["html"] = begin
          render_to_string(partial: "chat/messages/message", locals: { message: msg }, formats: [:html])
        rescue => e
          Rails.logger.warn("[WriterChat] Failed to render message ##{msg.id}: #{e.message}")
          nil
        end
      end
      json
    end

    # Build post context for the right pane
    # Render body through the same pipeline as the public post view / admin preview
    raw_body = @post.structured_content&.dig("body") || ""
    rendered_body = helpers.markdown_with_embeds(raw_body, post: @post)

    @post_context = {
      id: @post.id,
      title: @post.title,
      subtitle: @post.subtitle,
      tldr: @post.tldr,
      tldr_html: @post.tldr.present? ? helpers.markdown(@post.tldr) : "",
      body: raw_body,
      body_html: rendered_body,
      image_caption: @post.image_caption,
      image_caption_html: @post.image_caption.present? ? helpers.inline_markdown(@post.image_caption) : "",
      generation_status: @post.generation_status,
      generated_at: @post.generated_at&.iso8601,
      generation_tier: @post.generation_tier,
      outline: @post.outline,
      research_briefing: @post.research_briefing,
      research_context: {
        key_facts: (@post.research_context&.dig("key_facts") || []).first(15)
      },
      sources: @post.content_bundle&.content_bundle_items&.includes(:content_source)&.map { |i|
        { title: i.content_source.title, url: i.content_source.source_url }
      } || [],
      working_draft: @conversation.working_draft,
      writing_voice_id: @post.writing_voice_id,
      writing_context_id: @post.writing_context_id,
      voice_override_id: @conversation.metadata&.dig("voice_override_id"),
      context_override_id: @conversation.metadata&.dig("context_override_id"),
      available_voices: WritingVoice.active.includes(:user).order(:name).map { |v|
        { id: v.id, name: v.name, owner_name: v.user&.name || "System", is_primary: v.is_primary }
      },
      available_contexts: WritingContext.for_user(@post.author).ordered.map { |c|
        { id: c.id, name: c.name, slug: c.slug, is_global: c.is_global }
      }
    }

    # Version history for Plan/History pane
    @post_context[:versions] = @post.post_versions
      .select_for_list
      .includes(:superseded_by_processing_run, :initiated_by_user)
      .chronological
      .map { |v|
        pr = v.superseded_by_processing_run
        {
          id: v.id,
          version_number: v.version_number,
          sub_version: v.sub_version,
          display_version: v.display_version,
          trigger: v.snapshot_trigger,
          title: v.try(:snapshot_title),
          created_at: v.created_at.iso8601,
          generated_at: v.generated_at&.iso8601,
          duration_ms: pr&.duration_ms,
          generation_tier: pr&.metadata&.dig("thinking_mode"),
          initiated_by: v.initiated_by_user&.name,
          plan_summary: v.try(:plan_summary_text),
          plan_strategy: v.try(:plan_strategy_text),
          plan_edits_count: v.try(:plan_edits_count_val) || 0,
          edit_log: v.edit_log.presence
        }
      }

    # Image workshop data for the Images tab (enriched with CDN URLs)
    iw = @conversation.image_workshop
    @post_context[:image_workshop] = iw if iw.present?

    # Origin story — where did this post come from?
    bundle = @post.content_bundle
    if bundle
      items = bundle.content_bundle_items.includes(:content_source).order(:id)

      # Build rich source list with tweet text, author, URLs
      sources = items.map { |item|
        cs = item.content_source
        next unless cs
        # Extract @handle from source_url for tweets
        handle = cs.source_url&.match(%r{x\.com/([^/]+)/})&.captures&.first
        {
          role: item.role,
          title: cs.title,
          author: cs.author,
          handle: handle ? "@#{handle}" : nil,
          source_type: cs.source_type,
          source_url: cs.source_url,
          published_at: cs.published_at&.iso8601,
          text: cs.raw_content&.presence || cs.clean_content&.presence
        }
      }.compact

      root_source = sources.find { |s| s[:role] == "root" }

      @post_context[:origin] = {
        bundle_type: bundle.bundle_type,
        is_admin_created: root_source&.dig(:source_url)&.start_with?("admin://"),
        source_count: items.count,
        sources: sources,
        merges: (bundle.respond_to?(:merged_bundles) ? bundle.merged_bundles.includes(:content_bundle_items) : []).map { |mb|
          {
            merged_at: mb.merged_at&.iso8601,
            source_count: mb.content_bundle_items.count,
            bundle_type: mb.bundle_type
          }
        }
      }
    end

    render layout: false
  end

  # Execute the edit plan created by the Writer Chat agent
  def execute_writer_plan
    conversation = ChatConversation.visible.find_by!(
      user: current_user,
      context_type: "Post",
      context_id: @post.id
    )

    plan = conversation.edit_plan
    unless plan.present?
      render json: { error: "No edit plan found. Chat with the writer agent first." }, status: :unprocessable_entity
      return
    end

    # Lock to prevent race condition from double-clicks creating duplicate versions
    @post.with_lock do
      # Don't double-execute (content_locked? catches both PROCESSING_STATUSES and writer_step_N_of_M)
      if @post.content_locked?
        render json: { error: "Post is already being processed." }, status: :conflict
        return
      end

      # Snapshot before changes — preserve the plan and who initiated it
      if @post.generated_at.present?
        PostVersion.snapshot!(
          @post,
          trigger: "writer_chat",
          initiated_by_user: current_user,
          edit_plan: plan
        )
      end

      # Queue the job
      plan["user_id"] = current_user.id
      @post.update!(
        generation_status: :generating,
        async_job_type: "writer_edit",
        async_job_started_at: Time.current
      )
    end

    PostWriterJob.perform_later(
      @post.id,
      plan.to_json,
      conversation_id: conversation.id
    )

    respond_to do |format|
      format.json { render json: { status: "executing", edits: plan["edits"]&.length || 0 } }
      format.html { redirect_to edit_admin_post_path(@post), notice: "Writer edits started — #{plan["edits"]&.length || 0} changes queued." }
    end
  end

  def generation_status
    # Auto-clear stale async jobs (timeout swallowed, process crash, etc.)
    clear_stale_async_job!(@post)

    processing_run = @post.processing_runs.order(created_at: :desc).first

    render json: {
      status: @post.generation_status,
      updated_at: @post.updated_at.iso8601,
      async_job_started_at: @post.async_job_started_at&.iso8601,
      async_job_type: @post.async_job_type,
      step: step_info(@post.generation_status, async_job_type: @post.async_job_type),
      processing_run: processing_run ? {
        work_items_total: processing_run.work_items_total,
        work_items_success: processing_run.work_items_success,
        work_items_failed: processing_run.work_items_failed,
        current_step_detail: processing_run.current_step_detail
      } : nil,
      fact_check_summary: fact_check_summary(@post)
    }
  end

  # POST /admin/posts/:id/search_sources
  # Enqueues a PostSourceSearchJob and returns a search_id for polling.
  def search_sources
    search_id = SecureRandom.uuid
    query = params[:query].presence || @post.title

    PostSourceSearchJob.perform_later(@post.id, query, search_id)

    render json: { search_id: search_id, status: "searching" }
  end

  # GET /admin/posts/:id/search_sources_status?search_id=UUID
  # Returns the current status of a source search from Rails.cache.
  def search_sources_status
    search_id = params[:search_id]
    cache_key = PostSourceSearchJob.cache_key(@post.id, search_id)
    cached = Rails.cache.read(cache_key)

    if cached
      Rails.logger.info("[SourceSearch] Cache HIT for #{cache_key}: status=#{cached[:status]}")
      render json: cached
    else
      Rails.logger.info("[SourceSearch] Cache MISS for #{cache_key}")
      render json: { status: "not_found" }
    end
  end

  # POST /admin/posts/:id/generate_fact_check
  # Follows same async pattern as regenerate/reingest
  def generate_fact_check
    body = @post.structured_content&.dig("body")

    if body.blank?
      respond_to do |format|
        format.json { render json: { error: "Post has no body to fact-check" }, status: :unprocessable_entity }
        format.html { redirect_to edit_admin_post_path(@post), alert: "Post has no body to fact-check" }
      end
      return
    end

    # Clear stale jobs so re-triggering works without manual intervention
    clear_stale_async_job!(@post)

    previous_status = @post.generation_status
    @post.update!(
      generation_status: "fact_checking",
      async_job_type: "fact_checking",
      async_job_started_at: Time.current
    )

    begin
      FactCheckJob.perform_later(@post.id, previous_status: previous_status)
    rescue => e
      @post.update!(generation_status: previous_status, async_job_type: nil, async_job_started_at: nil)
      raise
    end

    respond_to do |format|
      format.json { render json: { post: post_json_full(@post) } }
      format.html { redirect_to fact_check_admin_post_path(@post), notice: "Fact-check started — results will appear when complete." }
    end
  end

  # GET /admin/posts/:id/fact_check
  def fact_check
    @fact_check = @post.structured_content&.dig("fact_check") || {}
  end

  # PATCH /admin/posts/:id/apply_fact_check
  def apply_fact_check
    decisions = params[:decisions]&.to_unsafe_h || {}
    result = FactCheckApplyService.new(@post, decisions: decisions, user: current_user).apply

    total_attempted = result.applied_count + result.skipped_count
    notice = if total_attempted == 0
      "Fact-check reviewed (no corrections accepted)"
    elsif result.skipped_count == 0
      "#{result.applied_count} fact-check correction(s) applied"
    else
      "Applied #{result.applied_count} of #{total_attempted} corrections (#{result.skipped_count} skipped — body may have been edited since fact-check ran)"
    end

    redirect_to fact_check_admin_post_path(@post), notice: notice
  end

  def set_featured_media
    media = ContentMedia.find(params[:media_id])

    unless media.displayable_as_image?
      respond_to do |format|
        format.json { render json: { error: "Media is not displayable as image" }, status: :unprocessable_entity }
        format.html { redirect_to edit_admin_post_path(@post), alert: "Media is not displayable as image" }
      end
      return
    end

    # Set the FK directly - no longer copying blobs
    @post.featured_content_media = media

    # Update structured_content to track which media was selected
    @post.structured_content ||= {}
    @post.structured_content["featured_media_id"] = media.id
    @post.save!

    # Enqueue caption generation
    caption_cache_key = "ai_caption:#{@post.id}:#{SecureRandom.hex(8)}"
    GenerateCaptionJob.perform_later(@post.id, media.id, caption_cache_key)

    respond_to do |format|
      format.json { render json: { success: true, media_id: media.id, caption_cache_key: caption_cache_key } }
      format.html { redirect_to edit_admin_post_path(@post), notice: "Featured media updated" }
    end
  rescue ActiveRecord::RecordNotFound
    respond_to do |format|
      format.json { render json: { error: "Media not found" }, status: :not_found }
      format.html { redirect_to edit_admin_post_path(@post), alert: "Media not found" }
    end
  end

  def clear_featured_media
    @post.update!(featured_content_media: nil)
    redirect_to edit_admin_post_path(@post), notice: "Featured media cleared"
  end

  def add_permaslug
    slug = params[:slug].to_s.strip.parameterize
    error = nil

    if slug.blank?
      error = "Slug cannot be blank"
    elsif Permaslug.exists?(slug: slug)
      error = "Slug '#{slug}' is already taken"
    else
      @permaslug = @post.permaslugs.create!(slug: slug, primary: false)
    end

    respond_to do |format|
      if error
        format.turbo_stream { render turbo_stream: turbo_stream.update("permaslug-flash", partial: "admin/posts/permaslug_flash", locals: { type: :alert, message: error }) }
        format.html { redirect_to edit_admin_post_path(@post), alert: error }
      else
        format.turbo_stream do
          render turbo_stream: [
            turbo_stream.append("permaslug-list", partial: "admin/posts/permaslug", locals: { permaslug: @permaslug, post: @post }),
            turbo_stream.update("permaslug-count", @post.permaslugs.count.to_s),
            turbo_stream.update("permaslug-flash", partial: "admin/posts/permaslug_flash", locals: { type: :notice, message: "Slug '#{slug}' added" })
          ]
        end
        format.html { redirect_to edit_admin_post_path(@post), notice: "Slug '#{slug}' added" }
      end
    end
  rescue => e
    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.update("permaslug-flash", partial: "admin/posts/permaslug_flash", locals: { type: :alert, message: "Failed to add slug: #{e.message}" }) }
      format.html { redirect_to edit_admin_post_path(@post), alert: "Failed to add slug: #{e.message}" }
    end
  end

  def set_primary_permaslug
    permaslug = @post.permaslugs.find(params[:permaslug_id])

    # Use update_slug! which handles the primary flag and post slug update
    @post.update_slug!(permaslug.slug)

    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: [
          turbo_stream.replace("permaslug-list", partial: "admin/posts/permaslug_items", locals: { post: @post }),
          turbo_stream.update("permaslug-flash", partial: "admin/posts/permaslug_flash", locals: { type: :notice, message: "Primary slug set to '#{permaslug.slug}'" })
        ]
      end
      format.html { redirect_to edit_admin_post_path(@post), notice: "Primary slug set to '#{permaslug.slug}'" }
    end
  rescue ActiveRecord::RecordNotFound
    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.update("permaslug-flash", partial: "admin/posts/permaslug_flash", locals: { type: :alert, message: "Slug not found" }) }
      format.html { redirect_to edit_admin_post_path(@post), alert: "Slug not found" }
    end
  end

  def destroy_permaslug
    permaslug = @post.permaslugs.find(params[:permaslug_id])
    slug_name = permaslug.slug
    permaslug_dom_id = ActionView::RecordIdentifier.dom_id(permaslug)

    if permaslug.primary?
      respond_to do |format|
        format.turbo_stream { render turbo_stream: turbo_stream.update("permaslug-flash", partial: "admin/posts/permaslug_flash", locals: { type: :alert, message: "Cannot delete the primary slug" }) }
        format.html { redirect_to edit_admin_post_path(@post), alert: "Cannot delete the primary slug" }
      end
      return
    end

    permaslug.destroy!

    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: [
          turbo_stream.remove(permaslug_dom_id),
          turbo_stream.update("permaslug-count", @post.permaslugs.count.to_s),
          turbo_stream.update("permaslug-flash", partial: "admin/posts/permaslug_flash", locals: { type: :notice, message: "Slug '#{slug_name}' deleted" })
        ]
      end
      format.html { redirect_to edit_admin_post_path(@post), notice: "Slug '#{slug_name}' deleted" }
    end
  rescue ActiveRecord::RecordNotFound
    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.update("permaslug-flash", partial: "admin/posts/permaslug_flash", locals: { type: :alert, message: "Slug not found" }) }
      format.html { redirect_to edit_admin_post_path(@post), alert: "Slug not found" }
    end
  end

  # ─────────────────────────────────────────────────────────
  # Revision Instructions
  # ─────────────────────────────────────────────────────────

  def save_revision
    # Store user_prompt as plain text
    @post.update!(user_prompt: params[:user_prompt].to_s)
    redirect_back fallback_location: edit_admin_post_path(@post, revise_open: 1), notice: "Saved."
  end

  # ─────────────────────────────────────────────────────────
  # Media Upload (images + video)
  # ─────────────────────────────────────────────────────────

  def upload_media
    unless params[:file].present?
      return render json: { error: "No file provided" }, status: :unprocessable_entity
    end

    file = params[:file]
    allowed = %w[image/jpeg image/png image/gif image/webp video/mp4 video/quicktime video/webm application/pdf]
    unless allowed.include?(file.content_type)
      return render json: { error: "Invalid file type" }, status: :unprocessable_entity
    end

    is_pdf = file.content_type == "application/pdf"

    # Ensure post has a bundle (create if manual post)
    bundle = @post.content_bundle || create_bundle_for_post(@post)

    # Create ContentSource
    source = ContentSource.create!(
      source_type: is_pdf ? :pdf_document : :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      title: file.original_filename,
      crawl_status: is_pdf ? :crawl_pending : :crawl_complete,
      metadata: { "uploaded_by" => current_user.id, "original_filename" => file.original_filename }
    )

    # Link to bundle
    bundle.content_bundle_items.create!(
      content_source: source,
      role: :uploaded_image,
      position: bundle.content_bundle_items.maximum(:position).to_i + 1
    )

    # Create ContentMedia
    media_type = if is_pdf
      :pdf_page
    elsif file.content_type.start_with?("video/")
      :video
    else
      :photo
    end

    media = source.content_media.create!(
      media_type: media_type,
      processing_status: :downloading,
      metadata: { "source" => "manual_upload" }
    )

    # Compute hash and check for duplicate
    content_hash = Digest::SHA256.hexdigest(file.read)
    file.rewind

    existing = ContentMedia.where.not(id: media.id).find_by(content_hash: content_hash)
    if existing&.extracted_text.present? && !is_pdf
      # Duplicate with OCR already done - copy results (skip for PDFs which need special processing)
      media.update!(
        content_hash: content_hash,
        duplicate_of_id: existing.id,
        extracted_text: existing.extracted_text,
        visual_description: existing.visual_description,
        processing_status: :complete
      )
      media.file.attach(existing.file.blob)
      source.update!(raw_content: existing.visual_description || existing.extracted_text || (media_type == :video ? "Uploaded video" : "Uploaded image"))
    else
      # Attach file and queue processing
      media.file.attach(
        io: file,
        filename: file.original_filename,
        content_type: file.content_type
      )
      media.update!(content_hash: content_hash, processing_status: :downloaded)

      if is_pdf
        ProcessUploadedPdfJob.perform_later(media.id)
      else
        ProcessUploadedMediaJob.perform_later(media.id)
      end
    end

    render json: {
      id: media.id,
      url: media.file.attached? ? url_for(media.file) : nil,
      processing_status: media.processing_status
    }
  rescue => e
    Rails.logger.error "[upload_media] #{e.class}: #{e.message}"
    Rails.logger.error e.backtrace.first(3).join("\n")
    render json: { error: e.message }, status: :unprocessable_entity
  end

  def media_status
    media = ContentMedia.find(params[:media_id])
    render json: {
      id: media.id,
      url: media.file.attached? ? url_for(media.file) : nil,
      thumbnail_url: media.thumbnail&.file&.attached? ? url_for(media.thumbnail.file) : nil,
      media_type: media.media_type,
      processing_status: media.processing_status,
      extracted_text: media.extracted_text&.truncate(100),
      width: media.metadata&.dig("width"),
      height: media.metadata&.dig("height"),
      last_error: media.last_error,
      generation_error_type: media.metadata&.dig("generation_error_type")
    }
  end

  # ─────────────────────────────────────────────────────────
  # AI Image Generation
  # ─────────────────────────────────────────────────────────

  def generate_image_concepts
    text = @post.body.presence || @post.content&.to_plain_text
    if text.blank?
      return render json: { error: "Post has no content to generate concepts from" }, status: :unprocessable_entity
    end

    cache_key = "ai_concepts:#{@post.id}:#{SecureRandom.hex(8)}"
    section_text = params[:section_text].presence
    GenerateConceptsJob.perform_later(@post.id, cache_key, section_text: section_text)

    render json: { cache_key: cache_key }
  end

  def concept_generation_status
    cache_key = params[:cache_key].to_s
    cached = Rails.cache.read(cache_key)

    if cached.nil?
      render json: { status: "pending" }
    else
      render json: cached
    end
  end

  def generate_image
    concept = params[:concept].to_s.strip
    if concept.blank?
      return render json: { error: "No concept provided" }, status: :unprocessable_entity
    end

    bundle = @post.content_bundle || create_bundle_for_post(@post)

    source = ContentSource.create!(
      source_type: :ai_generated_image,
      source_url: "ai-image://#{SecureRandom.uuid}",
      title: "AI generated: #{@post.title.to_s.truncate(80)}",
      crawl_status: :crawl_complete,
      metadata: {
        "concept" => concept,
        "model" => "dall-e-3",
        "post_id" => @post.id
      }
    )

    bundle.content_bundle_items.create!(
      content_source: source,
      role: :ai_generated_image,
      position: bundle.content_bundle_items.maximum(:position).to_i + 1
    )

    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :downloading,
      metadata: { "source" => "ai_generated", "concept" => concept.truncate(500) }
    )

    # Enqueue caption generation (will run after image completes)
    caption_cache_key = "ai_caption:#{@post.id}:#{SecureRandom.hex(8)}"
    GenerateCaptionJob.perform_later(@post.id, media.id, caption_cache_key, section_text: params[:section_text].presence)

    GenerateImageJob.perform_later(media.id, concept)

    render json: { media_id: media.id, caption_cache_key: caption_cache_key }
  rescue => e
    Rails.logger.error("[generate_image] #{e.class}: #{e.message}")
    render json: { error: e.message }, status: :unprocessable_entity
  end

  def render_media_card
    media = ContentMedia.find(params[:media_id])
    current_featured_id = @post.featured_content_media_id || @post.structured_content&.dig("featured_media_id")
    is_featured = current_featured_id == media.id

    render partial: "admin/posts/source_media", locals: { media: media, post: @post, is_featured: is_featured }
  end

  def caption_status
    cache_key = params[:cache_key].to_s
    cached = Rails.cache.read(cache_key)

    if cached.nil?
      render json: { status: "pending" }
    else
      render json: cached
    end
  end

  private

  def load_bookmark_metadata
    @bookmark_folders = BookmarkFolder.order(:id).map { |f| { id: f.id, name: f.name } }
    @admin_users = User.admins.order(:name).map { |u| { id: u.id, name: u.name } }
  end

  # Server-side filtering for pending review: tier, bookmarked, author.
  # Returns an ActiveRecord relation (not yet paginated) and sets ivars
  # for filter state (@tier_filter, @bookmarked_filter, @author_filter,
  # @filter_counts, @bookmarked_count) used by the view.
  def pending_filtered_posts
    posts = posts_scope.pending_review.newest_first.includes(:author, :content_bundle, :channels, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)

    if params[:author_id].present?
      @author_filter = User.find_by(id: params[:author_id])
      posts = posts.where(author_id: @author_filter.id) if @author_filter
    end

    if params[:x_account_id].present?
      @x_account_filter = XAccount.find_by(id: params[:x_account_id])
      posts = posts.from_x_account(@x_account_filter.id) if @x_account_filter
    end

    @article_source_accounts = XAccount.article_sources.order(:username)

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

    # Counts for filter pills (from base set before tier/bookmarked filter, after author/account filter)
    base = Post.pending_review
    base = base.where(author_id: @author_filter.id) if @author_filter
    base = base.from_x_account(@x_account_filter.id) if @x_account_filter
    @filter_counts = base.group(:generation_tier).count
    @filter_counts["all"] = base.count
    @bookmarked_count = PostNote.where(post_id: base.select(:id)).select(:post_id).distinct.count
    @folder_counts = PostNote.where(post_id: base.select(:id)).where.not(bookmark_folder_id: nil).group(:bookmark_folder_id).count("DISTINCT post_id")
    @merged_count = base.joins(:content_bundle).where.not(content_bundles: { merged_into_id: nil }).count

    # "Merged" filter — show only posts whose bundle was auto-merged into another
    @merged_filter = params[:merged] == "1"
    if @merged_filter
      posts = posts.joins(:content_bundle).where.not(content_bundles: { merged_into_id: nil })
    end

    posts
  end

  # Per-job-type timeouts for stale detection (used by GenerationStalenessDetector)
  STALE_JOB_TIMEOUTS = {
    "fact_checking" => 15.minutes,
    "reingesting" => 45.minutes,
    "writer_edit" => 20.minutes
  }.freeze
  STALE_JOB_DEFAULT_TIMEOUT = 45.minutes

  # Post-specific active statuses — all PROCESSING_STATUSES from the React side
  POST_ACTIVE_STATUSES = %w[
    generating reingesting fact_checking comparing_versions
    step_1_urls step_2_discovery step_3_parallel_io step_4_generation
    phase_1_research phase_2_write phase_3_source_audit phase_3_fact_check
  ].freeze

  def clear_stale_async_job!(post)
    timeout = STALE_JOB_TIMEOUTS[post.async_job_type] || STALE_JOB_DEFAULT_TIMEOUT

    # Primary: admin-triggered jobs with async_job_started_at
    clear_stale_generation!(post,
      status_field: :generation_status,
      active_values: POST_ACTIVE_STATUSES,
      timeout: timeout,
      started_field: :async_job_started_at,
      failed_status: "failed",
      on_stale: ->(p) {
        # Mark the stuck processing run as timed out
        stuck_run = p.processing_runs.where(status: "running").order(created_at: :desc).first
        stuck_run&.timeout!(final_step: "admin_stale_sweep")
        # Clear async job metadata
        p.update_columns(async_job_type: nil, async_job_started_at: nil)
      })

    # Fallback: auto-gen posts without async_job_started_at
    # (GeneratePostFromBundleJob never sets it, so clear_stale_generation! returns early)
    # Uses atomic WHERE to prevent TOCTOU race, matching GenerationStalenessDetector pattern.
    if post.async_job_started_at.nil? && POST_ACTIVE_STATUSES.include?(post.generation_status)
      rows = Post.where(id: post.id, async_job_started_at: nil)
        .where(generation_status: POST_ACTIVE_STATUSES)
        .where("updated_at < ?", STALE_JOB_DEFAULT_TIMEOUT.ago)
        .update_all(generation_status: "failed", async_job_type: nil)
      post.reload if rows > 0
    end
  end

  # Shared flow for regenerate and reingest actions.
  #
  #   ┌────────────┐    ┌──────────────┐    ┌──────────────┐    ┌──────────────┐
  #   │ Guard:     │ →  │ Parse tier,  │ →  │ MEGA valid?  │ →  │ Enqueue job  │
  #   │ can_regen? │    │ update post  │    │ (versions≥1) │    │ + respond    │
  #   └────────────┘    └──────────────┘    └──────────────┘    └──────────────┘
  #
  # Callers pass action-specific differences:
  #   job_class:           PostRegenerationJob or PostReingestJob
  #   initial_status:      :generating or :reingesting
  #   async_type_prefix:   "regenerating" or "reingesting"
  #   async_type_lfg_mega: "lfg_mega_regen_a" or "lfg_mega_reingest_a"
  #   notice:              success message
  #   extra_status_fields: additional fields for initial update (e.g. status: :draft)
  #
  # Yields updates hash for caller-specific additions (e.g. conditional display_date).
  def enqueue_generation_job!(job_class:, initial_status:, async_type_prefix:, async_type_lfg_mega:, notice:, extra_status_fields: {})
    unless @post.can_regenerate?
      message = "Cannot #{action_name} manual posts"
      respond_to do |format|
        format.json { render json: { error: message }, status: :unprocessable_entity }
        format.html { redirect_to edit_admin_post_path(@post), alert: message }
      end
      return
    end

    previous_status = @post.generation_status
    previous_post_status = @post.status

    updates = {
      generation_status: initial_status,
      async_job_type: async_type_prefix,
      async_job_started_at: Time.current
    }.merge(extra_status_fields)
    updates[:user_prompt] = params[:user_prompt] if params[:user_prompt].present?

    # Voice/context overrides: present key with null → clear; present key with value → set; absent key → preserve
    if params.key?(:voice_id)
      updates[:writing_voice_id] = params[:voice_id].present? ? params[:voice_id].to_i : nil
    end
    if params.key?(:context_id)
      updates[:writing_context_id] = params[:context_id].present? ? params[:context_id].to_i : nil
    end

    yield updates if block_given?

    @post.update!(updates)

    tier = params[:tier] || "lfg"  # Default to LFG (all posts get Opus+adaptive now)
    thinking_mode = "max_thinking"  # Always max_thinking — ThinkingStrategy handles depth
    synthesis = tier == "mega"
    revise = tier == "revise"
    chain_next = tier == "lfg_mega" ? :mega : nil

    # MEGA validation: need at least 1 past version (+ current post = 2 things to compare)
    # LFG→MEGA skips this — Part A creates the version that Part B needs
    if synthesis && @post.post_versions.count < 1
      respond_to do |format|
        format.json { render json: { error: "Need at least 1 past version for synthesis" }, status: :unprocessable_entity }
        format.html { redirect_to edit_admin_post_path(@post), alert: "Need at least 1 past version for MEGA ULTRA LFG" }
      end
      return
    end

    # Revise validation: need existing generated content
    if revise && !@post.generated_at.present?
      respond_to do |format|
        format.json { render json: { error: "Need existing generated content for revise" }, status: :unprocessable_entity }
        format.html { redirect_to edit_admin_post_path(@post), alert: "Need existing generated content for Revise" }
      end
      return
    end

    # Set async_job_type based on tier
    async_type = case tier
    when "mega"      then "#{async_type_prefix}_mega"
    when "lfg_mega"  then async_type_lfg_mega
    when "revise"    then @post.user_prompt.present? ? "#{async_type_prefix}_revise" : "#{async_type_prefix}_revise_upgrade"
    else                  async_type_prefix
    end
    @post.update!(async_job_type: async_type)

    skip_discovery = params[:skip_discovery].present? && ActiveModel::Type::Boolean.new.cast(params[:skip_discovery])

    begin
      job_class.perform_later(@post.id, thinking_mode: thinking_mode, synthesis: synthesis, chain_next: chain_next, skip_discovery: skip_discovery, revise: revise)
    rescue => e
      rollback = { generation_status: previous_status, async_job_type: nil, async_job_started_at: nil }
      rollback[:status] = previous_post_status if extra_status_fields.key?(:status)
      @post.update!(rollback)
      raise
    end

    respond_to do |format|
      format.json { render json: { post: post_json_full(@post) } }
      format.turbo_stream
      format.html { redirect_to edit_admin_post_path(@post), notice: notice }
    end
  end

  # Maps generation_status → { number:, total:, label: } for the progress bar.
  # Server computes step number + total; frontend just renders.
  #
  # ┌──────────────────────┬────────────────────────────────────────────────┬───────┐
  # │ async_job_type        │ Steps                                          │ Total │
  # ├──────────────────────┼────────────────────────────────────────────────┼───────┤
  # │ regenerating          │ Research → Write → Audit                       │   3   │
  # │ regenerating_mega     │ Compare → Research → Write → Audit             │   4   │
  # │ regenerating_revise   │ Enhance → Revise → Audit                       │   3   │
  # │ regenerating_revise_  │ Upgrade → Audit                                │   2   │
  # │   upgrade             │                                                │       │
  # │ reingesting           │ URLs → Discover → Fetch → Research → Write → A │   6   │
  # │ reingesting_mega      │ URLs → Disc → Fetch → Compare → Res → Wr → A  │   7   │
  # │ lfg_mega_regen_a      │ Research → Write → Audit (of 7)               │   7   │
  # │ lfg_mega_regen_b      │ Compare → Research → Write → Audit (of 7)     │   7   │
  # │ lfg_mega_reingest_a   │ URLs → Disc → Fetch → Res → Wr → A (of 10)   │  10   │
  # │ lfg_mega_reingest_b   │ Compare → Res → Wr → Audit (of 10)            │  10   │
  # └──────────────────────┴────────────────────────────────────────────────┴───────┘
  #
  REGEN_PHASES = {
    "phase_1_research"     => "Researching",
    "phase_2_write"        => "Writing",
    "phase_3_source_audit" => "Auditing sources",
  }.freeze

  REINGEST_STEPS = {
    "step_1_urls"       => "Processing URLs",
    "step_2_discovery"  => "Discovering content",
    "step_3_parallel_io" => "Fetching content",
  }.freeze

  # Each config: { steps: [status_key, label], transitional: { status => step_index } }
  # step_index is 0-based into the steps array.
  STEP_CONFIGS = {
    # ── Regen flows ──────────────────────────────────────────────────────────
    "regenerating" => {
      steps: REGEN_PHASES.map { |k, v| [k, v] },
      transitional: { "generating" => 0 },
    },
    "regenerating_mega" => {
      steps: [["comparing_versions", "Comparing versions"]] + REGEN_PHASES.map { |k, v| [k, v] },
      transitional: { "generating" => 1 },
    },

    # ── Revise flows (with feedback: 3 steps, without: 2 steps) ──────────
    "regenerating_revise" => {
      steps: [
        ["phase_1_research", "Enhancing outline"],
        ["phase_2_write", "Revising draft"],
        ["phase_3_source_audit", "Auditing sources"],
      ],
      transitional: { "generating" => 0 },
    },
    "regenerating_revise_upgrade" => {
      steps: [
        ["phase_2_write", "Upgrading draft"],
        ["phase_3_source_audit", "Auditing sources"],
      ],
      transitional: { "generating" => 0 },
    },

    # ── Reingest flows ───────────────────────────────────────────────────────
    "reingesting" => {
      steps: REINGEST_STEPS.map { |k, v| [k, v] } + REGEN_PHASES.map { |k, v| [k, v] },
      transitional: { "reingesting" => 0, "step_4_generation" => 3, "generating" => 3 },
    },
    "reingesting_mega" => {
      steps: REINGEST_STEPS.map { |k, v| [k, v] } +
             [["comparing_versions", "Comparing versions"]] +
             REGEN_PHASES.map { |k, v| [k, v] },
      transitional: { "reingesting" => 0, "step_4_generation" => 3, "generating" => 4 },
    },

    # ── LFG→MEGA Regen chain (7 steps across 2 jobs) ────────────────────────
    "lfg_mega_regen_a" => {
      steps: REGEN_PHASES.map { |k, v| [k, "Part A: #{v}"] },
      total_override: 7,
      transitional: { "generating" => 0 },
    },
    "lfg_mega_regen_b" => {
      steps: [["comparing_versions", "Part B: Comparing versions"]] +
             REGEN_PHASES.map { |k, v| [k, "Part B: #{v}"] },
      total_override: 7,
      offset: 3,
      transitional: { "generating" => 1 },
    },

    # ── LFG→MEGA Reingest chain (10 steps across 2 jobs) ────────────────────
    "lfg_mega_reingest_a" => {
      steps: REINGEST_STEPS.map { |k, v| [k, "Part A: #{v}"] } +
             REGEN_PHASES.map { |k, v| [k, "Part A: #{v}"] },
      total_override: 10,
      transitional: { "reingesting" => 0, "step_4_generation" => 3, "generating" => 3 },
    },
    "lfg_mega_reingest_b" => {
      steps: [["comparing_versions", "Part B: Comparing versions"]] +
             REGEN_PHASES.map { |k, v| [k, "Part B: #{v}"] },
      total_override: 10,
      offset: 6,
      transitional: { "generating" => 1 },
    },
    # ── Writer Chat edit plan execution ───────────────────────────────────
    # PostWriterJob emits dynamic statuses: writer_step_1_of_3, writer_step_2_of_3, etc.
    # Handled via dynamic_writer_step below, not static step keys.
    "writer_edit" => {
      steps: [],
      transitional: { "generating" => 0 },
      dynamic_writer_step: true,
    },
  }.freeze

  def step_info(status, async_job_type:)
    config = STEP_CONFIGS[async_job_type]
    return nil unless config

    steps = config[:steps]
    total = config[:total_override] || steps.size
    offset = config[:offset] || 0

    # Handle dynamic writer_step_N_of_M statuses from PostWriterJob
    if config[:dynamic_writer_step] && status&.match?(/\Awriter_step_(\d+)_of_(\d+)\z/)
      match = status.match(/\Awriter_step_(\d+)_of_(\d+)\z/)
      step_num, step_total = match[1].to_i, match[2].to_i
      return { number: step_num, total: step_total, label: "Applying edit #{step_num} of #{step_total}" }
    end

    # Find matching step by status key
    step_index = steps.index { |key, _| key == status }

    # Fall back to transitional status mapping
    step_index ||= config[:transitional]&.dig(status)

    return nil unless step_index

    { number: step_index + 1 + offset, total: total, label: steps[step_index][1] }
  end

  def create_bundle_for_post(post)
    # Create a placeholder ContentSource for the bundle root
    placeholder_source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://post-#{post.id}-#{SecureRandom.uuid}",
      title: post.title.presence || "Manual upload bundle",
      crawl_status: :crawl_complete
    )

    bundle = ContentBundle.create!(
      root_content_source: placeholder_source,
      bundle_type: :single,
      completeness_status: :bundle_complete,
      metadata: { "created_for" => "manual_upload", "post_id" => post.id }
    )

    # Add the placeholder as root item
    bundle.content_bundle_items.create!(
      content_source: placeholder_source,
      role: :root,
      position: 0
    )

    post.update!(content_bundle: bundle)
    bundle
  end

  def posts_scope
    scope = Post.where(newsroom: Current.newsroom)
    scope = scope.where(author: current_user) if current_newsroom_membership&.author?
    scope
  end

  def set_post
    # Look up globally (slug/permaslug needs full table), then verify newsroom scope.
    # This prevents cross-newsroom access: an admin in GL can't reach an RA post.
    @post = Post.find_by_slug_or_permaslug(params[:id])
    @post ||= Post.find_by(id: params[:id]) if params[:id].match?(/\A\d+\z/)
    raise ActiveRecord::RecordNotFound, "Post not found" unless @post
    raise ActiveRecord::RecordNotFound, "Post not found" unless posts_scope.exists?(id: @post.id)
  end

  def post_params
    params.require(:post).permit(
      :title, :subtitle, :content, :visibility, :status,
      :image_caption, :featured_image_source_url, :display_date, :published_at,
      :lock_version, :byline_override,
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

    # Keep legacy author_id in sync with the first (primary) author
    @post.update_column(:author_id, author_ids.first)
  end

  def post_json(post)
    {
      id: post.id,
      title: post.title,
      status: post.status,
      tldr: post.tldr,
      published_at: post.published_at&.iso8601,
      created_at: post.created_at&.iso8601,
      publish_at: post.publish_at&.iso8601,
      channels: post.channels.map { |c| { id: c.id, name: c.name } },
      pinned: post.pinned?,
      pinned_position: post.pinned_position,
      pinned_position_name: post.pinned_position_name,
      view_count: post.view_count,
      view_count_7d: post.view_count_7d,
      fact_check_summary: fact_check_summary(post),
      bookmarked: post.post_notes.any?,
      bookmarks: post.post_notes.includes(:author, :bookmark_folder).map { |n| bookmark_json(n) },
      my_bookmark: post.bookmarked_by?(current_user),
      edit_url: edit_admin_post_path(post),
      view_url: post_path(post)
    }
  end

  def post_json_full(post)
    meta = begin
      JSON.parse(post.generation_response).dig("meta") if post.generation_response.present?
    rescue StandardError
      nil
    end

    {
      id: post.id,
      title: post.title,
      status: post.status,
      generation_status: post.generation_status,
      # Fields required by AdminPostActions React component
      tldr: post.tldr,
      published_at: (post.display_date || post.created_at)&.iso8601,
      created_at: post.created_at&.iso8601,
      publish_at: post.publish_at&.iso8601,
      channels: post.channels.map { |c| { id: c.id, name: c.name } },
      # Extended fields
      can_regenerate: post.can_regenerate?,
      user_prompt: post.user_prompt,
      content_bundle: post.content_bundle ? {
        id: post.content_bundle.id,
        item_count: post.content_bundle.content_bundle_items.count
      } : nil,
      generation_meta: meta ? {
        confidence: meta["confidence"],
        confidence_reason: meta["confidence_reason"],
        missing_info: meta["missing_info"],
        confusion: meta["confusion"]
      } : nil,
      linked_bundles: post.associated_bundles.map do |bundle|
        linked_post = bundle.post
        {
          id: bundle.id,
          post_title: linked_post&.title&.truncate(40),
          post_edit_url: linked_post ? edit_admin_post_path(linked_post) : nil
        }
      end,
      fact_check_summary: fact_check_summary(post),
      generated_at: post.generated_at&.iso8601,
      outline_only: post.outline_only?,
      bookmarked: post.post_notes.any?,
      bookmarks: post.post_notes.includes(:author, :bookmark_folder).map { |n| bookmark_json(n) },
      my_bookmark: post.bookmarked_by?(current_user),
      edit_url: edit_admin_post_path(post),
      view_url: post_path(post),
      writing_voice_id: (post.respond_to?(:writing_voice_id) ? post.writing_voice_id : nil),
      writing_context_id: (post.respond_to?(:writing_context_id) ? post.writing_context_id : nil),
      available_voices: begin
        WritingVoice.active.includes(:user).order(:name).map { |v|
          { id: v.id, name: v.name, owner_name: v.user&.name || "System", owner_id: v.user_id, is_primary: v.is_primary }
        }
      rescue => e
        Rails.logger.warn "[post_json_full] Failed to load voices: #{e.class}"
        []
      end,
      available_contexts: begin
        WritingContext.for_user(post.author).ordered.map { |c|
          { id: c.id, name: c.name, slug: c.slug, is_global: c.is_global, owner_id: c.user_id }
        }
      rescue => e
        Rails.logger.warn "[post_json_full] Failed to load contexts: #{e.class}"
        []
      end,
      author_id: post.author_id
    }
  end

  def bookmark_json(note)
    {
      id: note.id,
      body: note.body,
      priority: note.priority,
      resolved_at: note.resolved_at&.iso8601,
      created_at: note.created_at.iso8601,
      author_name: note.author.first_name,
      bookmark_folder_id: note.bookmark_folder_id,
      folder: note.bookmark_folder ? { id: note.bookmark_folder.id, name: note.bookmark_folder.name } : nil
    }
  end

  def bookmark_params
    params.permit(:body, :priority, :bookmark_folder_id)
  end

  def fact_check_summary(post)
    fc = post.structured_content&.dig("fact_check")
    return nil unless fc

    summary = fc["summary"] || {}
    {
      status: fc["status"],
      actionable: summary["actionable"] || 0,
      advisory: summary["advisory"] || 0,
      red: summary["red"] || 0,
      yellow: summary["yellow"] || 0
    }
  end
end
