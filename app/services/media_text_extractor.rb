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

    # Download the image
    image_data = media.file.download
    base64_image = Base64.strict_encode64(image_data)
    media_type = media.file.content_type || "image/jpeg"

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
                Extract ALL text visible in this image. Include:
                - Headlines and titles
                - Body text and paragraphs
                - Captions and labels
                - Text in screenshots, documents, or signs
                - Any watermarks or attribution text

                If there is no text in the image, respond with exactly: [NO TEXT]

                Format the extracted text clearly, preserving paragraph structure where applicable.
              PROMPT
            }
          ]
        }
      ]
    )

    extracted = response.content.first.text.strip

    # Check if no text was found
    if extracted == "[NO TEXT]" || extracted.blank?
      media.update!(
        extracted_text: nil,
        ocr_completed_at: Time.current
      )
      @stats[:processed] += 1
    else
      media.update!(
        extracted_text: extracted,
        ocr_completed_at: Time.current
      )
      @stats[:processed] += 1
      @stats[:with_text] += 1
      log "[OCR] Extracted #{extracted.length} chars from media #{media.id}"
      log "[OCR] ---"
      log "[OCR] #{extracted.gsub(/\n+/, ' ').truncate(500)}"
      log "[OCR] ---"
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
