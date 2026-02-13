class Admin::HighlighterController < Admin::BaseController
  # GET /admin/highlighter
  def show
    @highlight_set = HighlightSet.find_by(id: params[:highlight_set_id]) if params[:highlight_set_id]
  end

  # POST /admin/highlighter/ocr
  # Accepts image upload, creates ContentMedia + HighlightSet, runs Google Vision OCR.
  def ocr
    unless params[:file].present?
      return render json: { error: "No file provided" }, status: :unprocessable_entity
    end

    file = params[:file]
    allowed = %w[image/jpeg image/png image/gif image/webp]
    unless allowed.include?(file.content_type)
      return render json: { error: "Invalid file type. Only images are supported." }, status: :unprocessable_entity
    end

    ActiveRecord::Base.transaction do
      # Create ContentMedia for the original image
      media = ContentMedia.create_from_upload!(
        file: file,
        uploaded_by: current_user.id,
        title: "Highlighter: #{file.original_filename}",
        metadata: { "source" => "highlighter" }
      )

      # Get image dimensions for coordinate normalization
      image = MiniMagick::Image.read(file.tempfile)
      image_width = image.width
      image_height = image.height
      file.rewind

      # Run Google Vision OCR
      base64_data = Base64.strict_encode64(file.read)
      file.rewind

      vision = GoogleVisionService.new
      ocr_result = vision.detect_text(
        image_data: base64_data,
        image_width: image_width,
        image_height: image_height
      )

      # Create HighlightSet with cached OCR data
      highlight_set = HighlightSet.create!(
        content_media: media,
        user: current_user,
        ocr_data: ocr_result
      )

      render json: {
        highlight_set_id: highlight_set.id,
        content_media_id: media.id,
        image_url: media.file.attached? ? url_for(media.file) : media.public_url,
        words: ocr_result[:words],
        lanes: ocr_result[:lanes]
      }
    end
  rescue GoogleVisionService::VisionError => e
    render json: { error: "OCR failed: #{e.message}" }, status: :unprocessable_entity
  rescue => e
    Rails.logger.error "[HighlighterController#ocr] #{e.class}: #{e.message}"
    Rails.logger.error e.backtrace.first(3).join("\n")
    render json: { error: e.message }, status: :unprocessable_entity
  end

  # POST /admin/highlighter/analyze
  # AI analysis of what to highlight. Returns 2-3 options.
  def analyze
    highlight_set = HighlightSet.find(params[:highlight_set_id])
    media = highlight_set.content_media

    unless params[:intent].present?
      return render json: { error: "Intent is required" }, status: :unprocessable_entity
    end

    # Read image from ContentMedia
    image_data = Base64.strict_encode64(media.attached_file.download)
    media_type = media.attached_file.content_type || "image/png"

    # Use cached OCR words + lanes
    words = highlight_set.ocr_data["words"] || highlight_set.ocr_data[:words] || []
    lanes = highlight_set.ocr_data["lanes"] || highlight_set.ocr_data[:lanes] || []

    service = HighlightAnalysisService.new
    result = service.analyze(
      image_data: image_data,
      media_type: media_type,
      intent: params[:intent],
      words: words,
      lanes: lanes,
      post_context: params[:post_context],
      instructions: params[:instructions]
    )

    # Update HighlightSet with analysis results
    highlight_set.update!(
      intent: params[:intent],
      instructions: params[:instructions],
      post_context: params[:post_context],
      options: result[:options]
    )

    render json: { options: result[:options] }
  rescue ActiveRecord::RecordNotFound
    render json: { error: "Highlight set not found" }, status: :not_found
  rescue HighlightAnalysisService::AnalysisError => e
    render json: { error: "Analysis failed: #{e.message}" }, status: :unprocessable_entity
  rescue => e
    Rails.logger.error "[HighlighterController#analyze] #{e.class}: #{e.message}"
    render json: { error: e.message }, status: :unprocessable_entity
  end

  # POST /admin/highlighter/save_regions
  # Save/update highlight regions (non-destructive, no image modification).
  def save_regions
    highlight_set = HighlightSet.find(params[:highlight_set_id])

    highlight_set.update!(
      active_regions: params[:active_regions] || [],
      active_option_index: params[:active_option_index]
    )

    render json: { highlight_set_id: highlight_set.id, saved: true }
  rescue ActiveRecord::RecordNotFound
    render json: { error: "Highlight set not found" }, status: :not_found
  end

  # POST /admin/highlighter/composite
  # Generate a composited image with highlights baked in.
  def composite
    highlight_set = HighlightSet.find(params[:highlight_set_id])

    if highlight_set.active_regions.blank?
      return render json: { error: "No highlight regions to composite" }, status: :unprocessable_entity
    end

    compositor = HighlightCompositor.new(highlight_set)
    composited_blob = compositor.generate

    # Create new ContentMedia for the composited result
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://highlighter-composite-#{SecureRandom.uuid}",
      title: "Highlighted: #{highlight_set.intent&.truncate(50) || 'manual'}",
      crawl_status: :crawl_complete,
      metadata: {
        "uploaded_by" => current_user.id,
        "source" => "highlighter_composite",
        "highlight_set_id" => highlight_set.id,
        "original_media_id" => highlight_set.content_media_id
      }
    )
    media = source.content_media.create!(media_type: :photo, processing_status: :downloaded)
    media.file.attach(
      io: StringIO.new(composited_blob),
      filename: "highlighted-#{highlight_set.id}.png",
      content_type: "image/png"
    )

    render json: {
      id: media.id,
      url: url_for(media.file),
      public_url: media.public_url
    }
  rescue ActiveRecord::RecordNotFound
    render json: { error: "Highlight set not found" }, status: :not_found
  rescue HighlightCompositor::CompositorError => e
    render json: { error: "Compositing failed: #{e.message}" }, status: :unprocessable_entity
  rescue => e
    Rails.logger.error "[HighlighterController#composite] #{e.class}: #{e.message}"
    Rails.logger.error e.backtrace.first(3).join("\n")
    render json: { error: e.message }, status: :unprocessable_entity
  end

  # GET /admin/highlight_sets/:id
  # Load existing HighlightSet for re-editing.
  def show_highlight_set
    highlight_set = HighlightSet.find(params[:id])
    media = highlight_set.content_media

    render json: {
      highlight_set_id: highlight_set.id,
      content_media_id: media.id,
      image_url: media.file.attached? ? url_for(media.file) : media.public_url,
      intent: highlight_set.intent,
      instructions: highlight_set.instructions,
      post_context: highlight_set.post_context,
      words: highlight_set.ocr_data["words"] || highlight_set.ocr_data[:words] || [],
      lanes: highlight_set.ocr_data["lanes"] || highlight_set.ocr_data[:lanes] || [],
      options: highlight_set.options,
      active_option_index: highlight_set.active_option_index,
      active_regions: highlight_set.active_regions
    }
  rescue ActiveRecord::RecordNotFound
    render json: { error: "Highlight set not found" }, status: :not_found
  end

  # DELETE /admin/highlight_sets/:id
  def destroy_highlight_set
    highlight_set = HighlightSet.find(params[:id])
    highlight_set.destroy!
    render json: { deleted: true }
  rescue ActiveRecord::RecordNotFound
    render json: { error: "Highlight set not found" }, status: :not_found
  end
end
