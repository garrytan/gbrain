class Admin::ContentMediaController < Admin::BaseController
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

    # YouTube videos don't have direct URLs we can process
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

  def takedown_sibling_ids(media)
    return [] if media.content_hash.blank?
    ContentMedia.unscoped
      .where(content_hash: media.content_hash)
      .where.not(id: media.id)
      .pluck(:id)
  end
end
