class MediaTextExtractor
  include GracefulShutdown

  def kill_file_name; @worker_id ? "ocr.#{@worker_id}" : "ocr"; end

  # Uses Claude Vision API to extract text from images

  def initialize(verbose: true, log_file: nil, worker_id: nil, total_workers: nil)
    @verbose = verbose
    @log_file = log_file
    @worker_id = worker_id
    @total_workers = total_workers
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.dig(:anthropic, :api_key))
    @stats = { processed: 0, skipped: 0, failed: 0, with_text: 0 }
  end

  def extract_all
    cleanup_kill_file  # Clear any stale kill file from previous run

    # Get IDs and partition for parallel workers
    all_ids = ContentMedia.needs_ocr.pluck(:id)

    if @worker_id && @total_workers
      # Each worker takes IDs where id % total_workers == worker_id
      my_ids = all_ids.select { |id| id % @total_workers == @worker_id }
      media_needing_ocr = ContentMedia.where(id: my_ids).needs_ocr
      worker_label = "[W#{@worker_id}]"
    else
      media_needing_ocr = ContentMedia.needs_ocr
      worker_label = ""
    end

    total = media_needing_ocr.count

    log "[OCR]#{worker_label} Starting text extraction for #{total} images..."
    log "[OCR]#{worker_label} #{kill_file_instructions}"

    start_time = Time.current
    media_needing_ocr.find_each.with_index do |media, index|
      # Check for graceful shutdown request
      if should_stop?
        log_shutdown(->(msg) { log(msg) })
        report_shutdown(processed: @stats[:processed], remaining: total - index, log_method: ->(msg) { log(msg) })
        return @stats
      end

      extract_text(media)

      if (index + 1) % 10 == 0 || index == total - 1
        elapsed = Time.current - start_time
        rate = (index + 1) / elapsed
        remaining = (total - index - 1) / rate
        log "[OCR] [#{index + 1}/#{total}] (#{((index + 1) * 100.0 / total).round(1)}%) ETA: #{format_duration(remaining)} - Text found: #{@stats[:with_text]}"
      end

      # Tier 3: 2,000 RPM - no delay needed, API call time is the bottleneck
    end

    log "[OCR] Complete! Processed: #{@stats[:processed]}, With text: #{@stats[:with_text]}, Skipped: #{@stats[:skipped]}, Failed: #{@stats[:failed]}"
    @stats
  end

  def extract_text(media)
    return skip(media, "not a photo") unless media.photo?
    return skip(media, "no file attached") unless media.file.attached?

    # Download the image (resized if >5MB)
    if media.needs_resize_for_ocr?
      original_size = media.file.blob.byte_size
      log "[OCR] Media #{media.id}: Resizing from #{(original_size / 1.megabyte.to_f).round(1)}MB for OCR..."
    end

    image_data, media_type = media.image_data_for_ocr
    return skip(media, "could not get image data") unless image_data

    base64_image = Base64.strict_encode64(image_data)

    # Call Claude Vision
    response = @client.messages.create(
      model: "claude-sonnet-4-20250514",
      max_tokens: 2000,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: media_type,
                data: base64_image
              }
            },
            {
              type: "text",
              text: <<~PROMPT
                Analyze this image and return JSON with two fields:

                1. "visual_description": Detailed description of this image (3-6 sentences). Include:
                   - Image type (photo, infographic, screenshot, chart, meme, political cartoon, etc.)
                   - Visual layout, structure, and design choices
                   - People shown (identify public figures if recognizable, describe others)
                   - Objects, symbols, icons, and their arrangement
                   - Colors, style, and visual tone
                   - The apparent meaning, message, or argument being made
                   - Political or social context if relevant
                   - Any irony, satire, or subtext

                2. "extracted_text": ALL text visible in the image. Include headlines, body text, captions, labels. Use newlines to preserve structure. If no text, use null.

                Return ONLY valid JSON, no markdown:
                {"visual_description": "...", "extracted_text": "..."}
              PROMPT
            }
          ]
        }
      ]
    )

    raw_response = response.content.first.text.strip

    # Parse JSON response
    parsed = parse_json_response(raw_response)
    visual_desc = parsed[:visual_description]
    extracted_text = parsed[:extracted_text]

    media.update!(
      visual_description: visual_desc,
      extracted_text: extracted_text,
      ocr_completed_at: Time.current
    )
    @stats[:processed] += 1

    if extracted_text.present?
      @stats[:with_text] += 1
      log "[OCR] Media #{media.id}: #{visual_desc&.truncate(100)}"
      log "[OCR]   Text: #{extracted_text.gsub(/\n+/, ' ').truncate(200)}"
    else
      log "[OCR] Media #{media.id}: #{visual_desc&.truncate(100)} (no text)"
    end
  rescue => e
    log "[OCR] Error processing media #{media.id}: #{e.message}"
    @stats[:failed] += 1
  end

  private

  def skip(media, reason)
    log "[OCR] Skipping media #{media.id}: #{reason}"
    @stats[:skipped] += 1
  end

  def parse_json_response(raw)
    # Try to extract JSON from response (may have markdown wrapper)
    json_str = raw.gsub(/\A```json\s*/, "").gsub(/\s*```\z/, "").strip
    parsed = JSON.parse(json_str, symbolize_names: true)
    {
      visual_description: parsed[:visual_description],
      extracted_text: parsed[:extracted_text]
    }
  rescue JSON::ParserError => e
    log "[OCR] JSON parse failed, treating as raw text: #{e.message}"
    # Fallback: treat entire response as extracted text (backwards compat)
    { visual_description: nil, extracted_text: raw }
  end

  def format_duration(seconds)
    return "0s" if seconds <= 0
    minutes = (seconds / 60).to_i
    secs = (seconds % 60).to_i
    minutes > 0 ? "#{minutes}m #{secs}s" : "#{secs}s"
  end

  def log(message)
    timestamp = Time.current.strftime("%Y-%m-%d %H:%M:%S")
    formatted = "[#{timestamp}] #{message}"
    puts formatted if @verbose
    @log_file&.puts(formatted)
    @log_file&.flush
  end
end
