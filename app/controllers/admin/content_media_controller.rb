class Admin::ContentMediaController < Admin::BaseController
  include GenerationStalenessDetector

  def index
    scope = ContentMedia.unscoped.where(deleted_at: nil)
                        .includes(:content_source)
                        .order(created_at: :desc)

    # Filters
    scope = scope.where(media_type: params[:media_type]) if params[:media_type].present?
    scope = scope.where(processing_status: params[:status]) if params[:status].present?
    if params[:search].present?
      term = "%#{params[:search]}%"
      scope = scope.left_joins(:content_source)
                   .where("content_sources.title ILIKE :term OR content_sources.source_url ILIKE :term OR content_media.extracted_text ILIKE :term", term: term)
    end

    @pagy, @media_items = pagy(scope, limit: 25)

    @stats = Rails.cache.fetch("admin/content_media_stats", expires_in: 5.minutes) do
      unscoped = ContentMedia.unscoped.where(deleted_at: nil)
      {
        total: unscoped.count,
        by_type: unscoped.group(:media_type).count,
        by_status: unscoped.group(:processing_status).count,
        with_analysis: unscoped.where.not(analysis_completed_at: nil).count
      }
    end
  end

  def show
    @media = ContentMedia.unscoped.where(deleted_at: nil).find(params[:id])
    @content_source = @media.content_source
  end

  def edit
    @media = ContentMedia.unscoped.where(deleted_at: nil).find(params[:id])
  end

  def update
    @media = ContentMedia.unscoped.where(deleted_at: nil).find(params[:id])

    if @media.update(media_params)
      # Update title on content source if provided
      if params.dig(:content_media, :title).present? && @media.content_source
        @media.content_source.update(title: params[:content_media][:title])
      end
      redirect_to admin_content_medium_path(@media), notice: "Media updated."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def ingest_url
    url = params[:url]&.strip
    if url.blank?
      redirect_to admin_content_media_path, alert: "URL is required."
      return
    end

    result = MediaIngestService.ingest_from_url(url, research_instructions: params[:research_instructions])

    if result[:success]
      redirect_to admin_content_medium_path(result[:content_media]), notice: "Media ingestion started."
    else
      redirect_to admin_content_media_path, alert: result[:error]
    end
  end

  def analyze
    @media = ContentMedia.unscoped.where(deleted_at: nil).find(params[:id])
    @media.update_columns(analysis_status: "analyzing", analysis_started_at: Time.current)
    MediaAnalysisJob.perform_later(@media.id)
    redirect_to admin_content_medium_path(@media), notice: "Analysis started."
  end

  def reprocess
    @media = ContentMedia.unscoped.where(deleted_at: nil).find(params[:id])
    @media.update_columns(analysis_status: "reprocessing", analysis_started_at: Time.current)
    @media.reset_for_retry!
    MediaIngestJob.perform_later(@media.content_source_id)
    redirect_to admin_content_medium_path(@media), notice: "Reprocessing started."
  end

  def analysis_status
    @media = ContentMedia.unscoped.where(deleted_at: nil).find(params[:id])

    clear_stale_generation!(@media,
      status_field: :analysis_status,
      active_values: %w[analyzing reprocessing],
      timeout: 10.minutes,
      started_field: :analysis_started_at)

    render json: {
      status: @media.analysis_status,
      message: @media.analysis_status.in?(%w[analyzing reprocessing]) ? "Processing..." : nil
    }
  end

  def toggle_takedown
    @media = ContentMedia.unscoped.find(params[:id])

    if @media.taken_down?
      sibling_ids = takedown_sibling_ids(@media)
      @media.undo_takedown!
      render json: { success: true, taken_down: false, sibling_ids: sibling_ids }
    else
      @media.takedown!
      sibling_ids = takedown_sibling_ids(@media)
      render json: { success: true, taken_down: true, sibling_ids: sibling_ids }
    end
  rescue => e
    Rails.logger.error "[ContentMediaController] toggle_takedown failed: #{e.class} - #{e.message}"
    render json: { error: e.message }, status: :unprocessable_entity
  end

  def set_thumbnail
    @media = ContentMedia.find(params[:id])

    unless @media.video?
      return render json: { error: "Not a video" }, status: :unprocessable_entity
    end

    if @media.youtube?
      return render json: { error: "Cannot extract frames from YouTube videos" }, status: :unprocessable_entity
    end

    timestamp = params[:timestamp].to_f
    frame = VideoFrameExtractor.extract(@media, timestamp)

    render json: {
      success: true,
      thumbnail_url: frame.display_image_url,
      thumbnail_id: frame.id
    }
  rescue VideoFrameExtractor::ExtractionError => e
    render json: { error: e.message }, status: :unprocessable_entity
  rescue => e
    Rails.logger.error "[ContentMediaController] set_thumbnail failed: #{e.class} - #{e.message}"
    Rails.logger.error e.backtrace.first(5).join("\n")
    render json: { error: e.message }, status: :unprocessable_entity
  end

  private

  def media_params
    params.require(:content_media).permit(:research_instructions, :visual_description, :extracted_text, :media_type)
  end

  def takedown_sibling_ids(media)
    return [] if media.content_hash.blank?
    ContentMedia.unscoped
      .where(content_hash: media.content_hash)
      .where.not(id: media.id)
      .pluck(:id)
  end
end
