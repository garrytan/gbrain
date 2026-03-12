# Extracts text and images/charts from PDFs using Mistral OCR API
#
# Features:
#   - Text extraction from text-based and scanned PDFs
#   - Image/chart extraction with AI-generated descriptions
#   - Rate limit handling with exponential backoff
#
# Usage:
#   service = MistralOcrService.new(verbose: true)
#   result = service.extract_from_file("/path/to/file.pdf")
#   # => { success: true, text: "...", pages: 24, method: "text",
#   #      images: [{ base64: "...", type: "chart", description: "..." }] }
#
class MistralOcrService
  include VerboseLogging
  include GracefulShutdown

  def kill_file_name
    "pdf"
  end

  BASE_URL = "https://api.mistral.ai/v1"
  OCR_ENDPOINT = "#{BASE_URL}/ocr"
  OCR_MODEL = "mistral-ocr-latest"

  MAX_RETRIES = 3
  BASE_DELAY = 2  # seconds

  class OcrError < StandardError; end
  class RateLimitError < OcrError; end
  class ApiKeyMissingError < OcrError; end
  class UnsupportedFileError < OcrError; end

  attr_reader :verbose

  def initialize(verbose: false)
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Extract text and images from a PDF URL (preferred - no download needed)
  def extract_from_url(url)
    raise ApiKeyMissingError, "MISTRAL_API_KEY not configured" unless api_key.present?

    start_time = Time.current
    log "[MistralOcrService].extract - URL: #{url.truncate(60)}"

    result = call_ocr_api_with_retry(document_url: url)

    indent do
      if result[:success]
        log "[MistralOcrService].extract - complete, #{result[:text]&.length || 0} chars, #{result[:pages]} pages"
        if result[:images]&.any?
          log "[MistralOcrService].extract - found #{result[:images].count} figures/charts"
        end
      else
        log "[MistralOcrService].extract - failed: #{result[:error]}"
      end
    end

    track_ocr_usage(start_time, result)

    result
  rescue => e
    track_ocr_error(start_time, e)
    raise
  end

  # Extract text and images from a PDF file path (uploads as base64)
  def extract_from_file(file_path)
    raise ApiKeyMissingError, "MISTRAL_API_KEY not configured" unless api_key.present?
    raise UnsupportedFileError, "File not found: #{file_path}" unless File.exist?(file_path)

    start_time = Time.current
    log "[MistralOcrService].extract - file: #{File.basename(file_path)}"

    file_size = File.size(file_path)
    log "[MistralOcrService].extract - size: #{(file_size / 1024.0 / 1024.0).round(2)}MB"

    # Read and base64 encode
    base64_data = Base64.strict_encode64(File.read(file_path, mode: "rb"))

    result = call_ocr_api_with_retry(base64_data: base64_data)

    indent do
      if result[:success]
        log "[MistralOcrService].extract - complete, #{result[:text]&.length || 0} chars, #{result[:pages]} pages"
        if result[:images]&.any?
          log "[MistralOcrService].extract - found #{result[:images].count} figures/charts"
        end
      else
        log "[MistralOcrService].extract - failed: #{result[:error]}"
      end
    end

    track_ocr_usage(start_time, result)

    result
  rescue => e
    track_ocr_error(start_time, e)
    raise
  end

  private

  def track_ocr_usage(start_time, result)
    duration_ms = ((Time.current - start_time) * 1000).round
    ApiUsageLog.track!(
      service: "ocr", operation: "extract", model: OCR_MODEL,
      duration_ms: duration_ms, status: result[:success] ? "success" : "error",
      correlation_id: Thread.current[:active_job_id],
      metadata: { pages: result[:pages], images: result[:images]&.count }.compact
    )
  end

  def track_ocr_error(start_time, error)
    duration_ms = start_time ? ((Time.current - start_time) * 1000).round : nil
    ApiUsageLog.track!(
      service: "ocr", operation: "extract", model: OCR_MODEL,
      duration_ms: duration_ms, status: "error", error_class: error.class.name
    )
  end

  def api_key
    @api_key ||= Rails.application.credentials.dig(:mistral, :api_key) ||
                 ENV["MISTRAL_API_KEY"]
  end

  def call_ocr_api_with_retry(document_url: nil, base64_data: nil)
    retries = 0

    begin
      call_ocr_api(document_url: document_url, base64_data: base64_data)
    rescue RateLimitError => e
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * (2**(retries - 1))  # Exponential: 2, 4, 8 seconds
        indent do
          log "[MistralOcrService].extract - rate limited, retry #{retries}/#{MAX_RETRIES} in #{delay}s"
        end
        sleep(delay)
        retry
      else
        indent do
          log "[MistralOcrService].extract - max retries exceeded"
        end
        { success: false, error: "Rate limit exceeded after #{MAX_RETRIES} retries" }
      end
    rescue Faraday::TimeoutError => e
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * retries  # Linear: 2, 4, 6 seconds
        indent do
          log "[MistralOcrService].extract - timeout, retry #{retries}/#{MAX_RETRIES} in #{delay}s"
        end
        sleep(delay)
        retry
      else
        { success: false, error: "Timeout after #{MAX_RETRIES} retries" }
      end
    rescue => e
      { success: false, error: "#{e.class}: #{e.message}" }
    end
  end

  def call_ocr_api(document_url: nil, base64_data: nil)
    conn = Faraday.new do |f|
      f.request :json
      f.response :json
      f.adapter Faraday.default_adapter
      f.options.timeout = 300  # 5 minutes for large PDFs
      f.options.open_timeout = 30
    end

    response = conn.post(OCR_ENDPOINT) do |req|
      req.headers["Authorization"] = "Bearer #{api_key}"
      req.headers["Content-Type"] = "application/json"
      req.body = build_ocr_request(document_url: document_url, base64_data: base64_data)
    end

    handle_ocr_response(response)
  end

  def build_ocr_request(document_url: nil, base64_data: nil)
    request = {
      model: OCR_MODEL,
      include_image_base64: true
    }

    if document_url
      request[:document] = {
        type: "document_url",
        document_url: document_url
      }
    elsif base64_data
      request[:document] = {
        type: "base64",
        base64: base64_data
      }
    end

    request
  end

  def handle_ocr_response(response)
    case response.status
    when 200
      body = response.body
      pages_data = body["pages"] || []

      # Combine all page markdown into full text
      full_text = pages_data.map { |p| p["markdown"] }.compact.join("\n\n---\n\n")

      # Collect all images from all pages
      all_images = []
      pages_data.each_with_index do |page, idx|
        page_num = page["index"] || idx + 1

        # Extract images
        (page["images"] || []).each do |img|
          all_images << {
            page: page_num,
            type: "image",
            id: img["id"],
            base64: img["image_base64"],
            short_description: img["id"],
            detailed_description: nil,
            extracted_data: nil
          }
        end

        # Extract tables as images too (they have visual representation)
        (page["tables"] || []).each do |table|
          all_images << {
            page: page_num,
            type: "table",
            id: table["id"],
            content: table["content"],
            short_description: "Table on page #{page_num}",
            detailed_description: table["content"]&.truncate(500),
            extracted_data: table["content"]
          }
        end
      end

      {
        success: true,
        text: full_text,
        pages: pages_data.count,
        method: "ocr",
        images: all_images,
        raw_response: body
      }
    when 429
      raise RateLimitError, "Rate limited by Mistral API"
    when 401
      { success: false, error: "Invalid API key" }
    when 400
      { success: false, error: "Bad request: #{response.body}" }
    else
      { success: false, error: "API error: #{response.status} - #{response.body}" }
    end
  end
end
