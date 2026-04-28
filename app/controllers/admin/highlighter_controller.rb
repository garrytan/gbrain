class Admin::HighlighterController < Admin::BaseController
  # GET /admin/highlighter
  def show
    @highlight_set = HighlightSet.find_by(id: params[:highlight_set_id]) if params[:highlight_set_id]
  end

  # POST /admin/highlighter/ocr
  # Accepts image upload OR content_media_id for existing media.
  # Creates HighlightSet + runs Google Vision OCR.
  # If HighlightSet already exists for the media, returns cached OCR data.
  def ocr
    if params[:content_media_id].present?
      media = ContentMedia.find_by(id: params[:content_media_id])
      return render json: { error: "Media not found" }, status: :unprocessable_entity unless media
      return render json: { error: "Media has no attached file" }, status: :unprocessable_entity unless media.attached_file&.attached?

      # Find-or-create: return existing HighlightSet with cached OCR if present
      existing = media.highlight_set
      if existing&.ocr_data.present?
        return render json: {
          highlight_set_id: existing.id,
          content_media_id: media.id,
          image_url: media.file.attached? ? url_for(media.file) : media.public_url,
          words: existing.ocr_data["words"] || existing.ocr_data[:words] || [],
          lanes: existing.ocr_data["lanes"] || existing.ocr_data[:lanes] || []
        }
      end

      run_ocr(media)
    elsif params[:file].present?
      file = params[:file]
      allowed = %w[image/jpeg image/png image/gif image/webp]
      unless allowed.include?(file.content_type)
        return render json: { error: "Invalid file type. Only images are supported." }, status: :unprocessable_entity
      end

      media = ContentMedia.create_from_upload!(
        file: file,
        uploaded_by: current_user.id,
        newsroom: Current.newsroom || Newsroom.default,
        title: "Highlighter: #{file.original_filename}",
        metadata: { "source" => "highlighter" }
      )
      run_ocr(media)
    else
      render json: { error: "No file or content_media_id provided" }, status: :unprocessable_entity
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
  # Attaches the result to highlight_set.composited_file (replaces previous).
  def composite
    highlight_set = HighlightSet.find(params[:highlight_set_id])

    if highlight_set.active_regions.blank?
      return render json: { error: "No highlight regions to composite" }, status: :unprocessable_entity
    end

    compositor = HighlightCompositor.new(highlight_set)
    composited_blob = compositor.generate

    # Attach composited file to HighlightSet (replaces previous if re-compositing)
    highlight_set.composited_file.attach(
      io: StringIO.new(composited_blob),
      filename: "highlighted-#{highlight_set.id}.png",
      content_type: "image/png"
    )

    render json: {
      highlight_set_id: highlight_set.id,
      content_media_id: highlight_set.content_media_id,
      url: url_for(highlight_set.composited_file),
      public_url: CdnUrlService.url(highlight_set.composited_file.blob.key)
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

  # GET /admin/highlighter/download?highlight_set_id=X
  # Streams the composited image as a file download (avoids CORS issues with S3).
  def download
    highlight_set = HighlightSet.find(params[:highlight_set_id])

    unless highlight_set.composited_file.attached?
      return redirect_to admin_highlighter_path, alert: "No composited image to download"
    end

    send_data highlight_set.composited_file.download,
      filename: "highlighted-#{highlight_set.id}.png",
      type: "image/png",
      disposition: "attachment"
  rescue ActiveRecord::RecordNotFound
    redirect_to admin_highlighter_path, alert: "Highlight set not found"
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

  private

  # Shared OCR pipeline: download image → Vision OCR → find-or-create HighlightSet → JSON response
  def run_ocr(media)
    image_data = media.attached_file.download
    image = MiniMagick::Image.read(StringIO.new(image_data))
    image_width = image.width
    image_height = image.height

    base64_data = Base64.strict_encode64(image_data)

    vision = GoogleVisionService.new
    ocr_result = vision.detect_text(
      image_data: base64_data,
      image_width: image_width,
      image_height: image_height
    )

    # Find-or-create HighlightSet (handles unique index constraint)
    highlight_set = media.highlight_set || HighlightSet.new(content_media: media, user: current_user)
    highlight_set.ocr_data = ocr_result
    highlight_set.user = current_user unless highlight_set.persisted?
    highlight_set.save!

    render json: {
      highlight_set_id: highlight_set.id,
      content_media_id: media.id,
      image_url: media.file.attached? ? url_for(media.file) : media.public_url,
      words: ocr_result[:words],
      lanes: ocr_result[:lanes]
    }
  end
end
