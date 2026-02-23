class Admin::XThreadsController < Admin::BaseController
  before_action :set_x_thread, only: [
    :show, :update, :destroy,
    :regenerate, :edit_tweet, :generation_status,
    :upload_media, :schedule, :unschedule, :post_now,
    :mine_atoms, :assemble
  ]

  def index
    threads = XThread.newest_first.includes(:post, :created_by)
    @pagy, @x_threads = pagy(threads, limit: 20)
  end

  def show
    respond_to do |format|
      format.html
      format.json { render json: { thread: @x_thread.as_json_for_editor } }
    end
  end

  def create
    post = find_post_from_params
    return render json: { error: "Post not found" }, status: :not_found unless post

    x_thread = XThread.create!(
      post: post,
      created_by: current_user,
      tweets: [],
      direction: params[:direction],
      generation_status: "generating"
    )

    XThreadDesignJob.perform_later(x_thread.id, direction: params[:direction])

    respond_to do |format|
      format.json { render json: { thread: x_thread.as_json_for_editor }, status: :created }
      format.html { redirect_to admin_x_thread_path(x_thread), notice: "Thread design started" }
    end
  end

  # Auto-save from React (debounced PATCH)
  def update
    @x_thread.update!(x_thread_params)

    respond_to do |format|
      format.json { render json: { thread: @x_thread.as_json_for_editor } }
    end
  end

  def destroy
    @x_thread.destroy!

    respond_to do |format|
      format.json { render json: { removed: true } }
      format.html { redirect_to admin_x_threads_path, notice: "Thread deleted" }
    end
  end

  # Full thread regeneration (Opus, agentic)
  def regenerate
    @x_thread.update!(
      direction: params[:direction].presence || @x_thread.direction,
      generation_status: "generating"
    )
    XThreadDesignJob.perform_later(@x_thread.id, direction: @x_thread.direction)

    render json: { thread: @x_thread.reload.as_json_for_editor }
  end

  # Single-tweet operations: regenerate, rewrite_to_fit, split
  def edit_tweet
    position = params[:position].to_i
    action = params[:action_type]

    service = XThreadEditService.new(@x_thread)

    case action
    when "regenerate"
      service.regenerate!(position: position)
    when "rewrite_to_fit"
      service.rewrite_to_fit!(position: position)
    when "split"
      service.split!(position: position)
    else
      return render json: { error: "Unknown action: #{action}" }, status: :unprocessable_entity
    end

    render json: { thread: @x_thread.reload.as_json_for_editor }
  end

  # Poll endpoint for generation progress
  def generation_status
    render json: {
      generation_status: @x_thread.generation_status || "idle",
      thread: @x_thread.as_json_for_editor
    }
  end

  # Upload image for tweet media
  def upload_media
    unless params[:file].present?
      return render json: { error: "No file provided" }, status: :unprocessable_entity
    end

    file = params[:file]
    allowed = %w[image/jpeg image/png image/gif image/webp]
    unless allowed.include?(file.content_type)
      return render json: { error: "Invalid file type" }, status: :unprocessable_entity
    end

    # Create ContentMedia directly (no need for full bundle pipeline)
    source = @x_thread.post.content_bundle&.content_sources&.first
    source ||= ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://x-thread-#{@x_thread.id}-#{SecureRandom.uuid}",
      title: file.original_filename
    )

    cm = ContentMedia.create!(
      content_source: source,
      media_type: :photo,
      content_type: file.content_type,
      original_filename: file.original_filename
    )

    cm.file.attach(file)
    cm.update!(processing_status: :complete)

    render json: {
      id: cm.id,
      url: cm.public_url,
      content_type: cm.content_type
    }
  end

  def schedule
    time = Time.zone.parse(params[:scheduled_at])
    return render json: { error: "Invalid time" }, status: :unprocessable_entity unless time

    @x_thread.schedule!(time)
    render json: { thread: @x_thread.as_json_for_editor }
  end

  def unschedule
    @x_thread.unschedule!
    render json: { thread: @x_thread.as_json_for_editor }
  end

  def post_now
    @x_thread.post_now!
    XThreadPostJob.perform_later(@x_thread.id)
    render json: { thread: @x_thread.reload.as_json_for_editor }
  end

  # Extract content atoms from the post's research data
  def mine_atoms
    service = ContentAtomMinerService.new(@x_thread.post)
    atoms = service.mine!

    render json: { atoms: atoms }
  rescue => e
    render json: { error: "Failed to mine atoms: #{e.message}" }, status: :unprocessable_entity
  end

  # Generate a thread from selected content atoms
  def assemble
    atoms = params[:atoms]
    return render json: { error: "No atoms provided" }, status: :unprocessable_entity if atoms.blank?

    @x_thread.update!(generation_status: "generating")

    # Run assembly in background job
    XThreadAssembleJob.perform_later(@x_thread.id, atoms: atoms.map(&:to_unsafe_h))

    render json: { thread: @x_thread.reload.as_json_for_editor }
  end

  private

  def set_x_thread
    @x_thread = XThread.find(params[:id])
  end

  def x_thread_params
    permitted = params.require(:x_thread).permit(:direction)
    # tweets is a JSONB array of hashes — can't use standard strong params
    if params[:x_thread][:tweets].present?
      permitted[:tweets] = params[:x_thread][:tweets].map do |tweet|
        tweet.permit(:position, :text, :quote_tweet_url, :card_url, :x_tweet_id, :posted_at, media_content_media_ids: []).to_h
      end
    end
    permitted
  end

  def find_post_from_params
    if params[:post_id].present?
      Post.find_by(id: params[:post_id])
    elsif params[:post_url].present?
      slug = params[:post_url].split("/").last
      Post.find_by_permaslug(slug) || Post.find_by(id: slug)
    end
  end
end
