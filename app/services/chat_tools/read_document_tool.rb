# Chat tool: download images or PDFs from URLs and extract text via OCR.
#
# Handles two content types:
#   - Images (JPEG/PNG/GIF/WebP/AVIF) → MediaTextExtractor (Claude Vision)
#   - PDFs → MistralOcrService (Mistral OCR API)
#
# Data flow:
#
#   read_document({ urls: ["https://i.redd.it/page.jpg", "https://example.com/doc.pdf"] })
#       │
#       ├── Rate limit check (5/hr/user)
#       │
#       ├── For each URL (max 3):
#       │    ├── validate_url! (SSRF: reject private/link-local IPs)
#       │    ├── PDF fast path: .pdf extension → MistralOcrService.extract_from_url
#       │    ├── Download bytes (Chrome UA, ≤3 redirects, 20MB cap)
#       │    ├── Detect format: %PDF → MistralOcr | image magic → Vision OCR
#       │    ├── [Image] Resize if >5MB → MiniMagick 1500x1500
#       │    └── [Image] MediaTextExtractor.analyze_image
#       │
#       └── Format results → return to agent
#
module ChatTools
  class ReadDocumentTool < BaseTool
    include RateLimiter

    MAX_URLS_PER_CALL = 3
    MAX_IMAGE_BYTES = 5.megabytes
    MAX_DOWNLOAD_BYTES = 20.megabytes
    MAX_REDIRECTS = 3
    OPEN_TIMEOUT = 10   # seconds
    READ_TIMEOUT = 30   # seconds
    USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " \
                 "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

    # RFC 5737 / RFC 6890 private and reserved IP ranges
    BLOCKED_IP_RANGES = [
      IPAddr.new("127.0.0.0/8"),       # loopback
      IPAddr.new("10.0.0.0/8"),        # private
      IPAddr.new("172.16.0.0/12"),     # private
      IPAddr.new("192.168.0.0/16"),    # private
      IPAddr.new("169.254.0.0/16"),    # link-local / AWS metadata
      IPAddr.new("0.0.0.0/8"),         # "this" network
      IPAddr.new("::1/128"),           # IPv6 loopback
      IPAddr.new("fc00::/7"),          # IPv6 unique local
      IPAddr.new("fe80::/10"),         # IPv6 link-local
    ].freeze

    def self.name
      "read_document"
    end

    def self.description
      "Download one or more images or PDFs from URLs and extract text via OCR. " \
      "Use when the user shares image or PDF URLs that contain text — scanned documents, " \
      "screenshots, infographics, newspaper pages, Reddit image galleries (i.redd.it links), PDF reports. " \
      "Returns extracted text AND a visual description of each image. " \
      "URLs must be direct file links (not gallery pages or HTML wrappers). " \
      "Do NOT use for regular photos where text extraction isn't the goal."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          urls: {
            type: "array",
            items: { type: "string" },
            description: "One or more image or PDF URLs to read (max #{MAX_URLS_PER_CALL}). " \
                         "Must be direct file links (jpg, png, webp, gif, pdf, etc.)"
          }
        },
        required: ["urls"]
      }
    end

    def call(input)
      urls = Array(input["urls"] || input[:urls]).first(MAX_URLS_PER_CALL).map(&:strip).reject(&:blank?)
      return "Please provide at least one image or PDF URL." if urls.empty?

      max_per_hour = AppConstants.read_document[:chat_rate_limit_per_hour] || 5
      check_rate_limit!("read_document", max_per_hour: max_per_hour)

      results = urls.map { |url| process_url(url) }
      format_results(results, urls)
    rescue RateLimiter::LimitExceeded => e
      "Document reading rate limit reached (#{e.max_per_hour} per hour). Try again later."
    rescue => e
      Rails.logger.warn("ReadDocumentTool error: #{e.class}: #{e.message}")
      "Document reading temporarily unavailable. Try again in a moment."
    end

    private

    # ─────────────────────────────────────────────────────────
    # URL processing
    # ─────────────────────────────────────────────────────────

    def process_url(url)
      validate_url!(url)

      # PDF fast path: .pdf extension → pass URL to Mistral directly (no download)
      if url.match?(/\.pdf(\?.*)?$/i)
        return process_pdf_url(url)
      end

      # Download the content
      result = fetch_content(url)
      unless result[:success]
        return { url: url, error: "Could not download: #{result[:error]}" }
      end

      body = result[:body]

      # Route based on magic bytes
      if body.bytesize >= 4 && body[0, 4] == "%PDF"
        process_pdf_bytes(url, body)
      elsif (media_type = ImageFormatDetector.detect(body))
        process_image(url, body, media_type)
      else
        { url: url, error: "Not a recognized image or PDF format" }
      end
    rescue SocketError, Errno::ECONNREFUSED, Errno::EHOSTUNREACH => e
      { url: url, error: "Could not connect: #{e.message}" }
    rescue Net::OpenTimeout, Net::ReadTimeout => e
      { url: url, error: "Request timed out" }
    rescue OpenSSL::SSL::SSLError => e
      { url: url, error: "SSL error: #{e.message}" }
    rescue => e
      Rails.logger.warn("ReadDocumentTool: error for #{url}: #{e.class}: #{e.message}")
      { url: url, error: "Failed to process: #{e.message}" }
    end

    # ─────────────────────────────────────────────────────────
    # SSRF validation
    # ─────────────────────────────────────────────────────────

    def validate_url!(url)
      unless url.match?(/\Ahttps?:\/\//i)
        raise ArgumentError, "Not a valid HTTP/HTTPS URL"
      end

      uri = URI.parse(url)
      hostname = uri.host

      # Reject localhost by name
      if hostname&.match?(/\A(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])\z/i)
        raise ArgumentError, "URL points to a blocked address"
      end

      # Resolve DNS and check IP against blocklist
      begin
        ip_str = Resolv.getaddress(hostname)
        ip = IPAddr.new(ip_str)
        if BLOCKED_IP_RANGES.any? { |range| range.include?(ip) }
          raise ArgumentError, "URL points to a blocked address"
        end
      rescue Resolv::ResolvError
        raise ArgumentError, "Could not resolve hostname: #{hostname}"
      end
    end

    # ─────────────────────────────────────────────────────────
    # Image processing
    # ─────────────────────────────────────────────────────────

    def process_image(url, body, media_type)
      # Resize if over 5MB
      if body.bytesize > MAX_IMAGE_BYTES
        body, media_type = resize_image(body)
        return { url: url, error: "Image too large to process even after resize" } unless body
      end

      ocr_result = MediaTextExtractor.analyze_image(body, media_type)

      {
        url: url,
        visual_description: ocr_result[:visual_description],
        extracted_text: ocr_result[:extracted_text]
      }
    end

    def resize_image(data)
      image = MiniMagick::Image.read(data)
      image.resize("1500x1500>")
      image.format("jpeg")
      [image.to_blob, "image/jpeg"]
    rescue => e
      Rails.logger.warn("ReadDocumentTool: resize failed: #{e.message}")
      [nil, nil]
    end

    # ─────────────────────────────────────────────────────────
    # PDF processing
    # ─────────────────────────────────────────────────────────

    def process_pdf_url(url)
      result = MistralOcrService.new.extract_from_url(url)
      normalize_pdf_result(url, result)
    rescue MistralOcrService::ApiKeyMissingError
      { url: url, error: "PDF reading is not currently available" }
    rescue => e
      Rails.logger.warn("ReadDocumentTool: PDF URL error for #{url}: #{e.class}: #{e.message}")
      { url: url, error: "Failed to process PDF: #{e.message}" }
    end

    def process_pdf_bytes(url, body)
      tempfile = Tempfile.new(["read_doc", ".pdf"], binmode: true)
      tempfile.write(body)
      tempfile.rewind

      result = MistralOcrService.new.extract_from_file(tempfile.path)
      normalize_pdf_result(url, result)
    rescue MistralOcrService::ApiKeyMissingError
      { url: url, error: "PDF reading is not currently available" }
    rescue => e
      Rails.logger.warn("ReadDocumentTool: PDF bytes error for #{url}: #{e.class}: #{e.message}")
      { url: url, error: "Failed to process PDF: #{e.message}" }
    ensure
      tempfile&.close
      tempfile&.unlink
    end

    # Normalize MistralOcrService result to same shape as image OCR results.
    def normalize_pdf_result(url, result)
      unless result[:success]
        return { url: url, error: "PDF processing failed: #{result[:error]}" }
      end

      {
        url: url,
        visual_description: "PDF document, #{result[:pages]} page#{'s' if result[:pages] != 1}",
        extracted_text: result[:text]
      }
    end

    # ─────────────────────────────────────────────────────────
    # HTTP download
    # ─────────────────────────────────────────────────────────

    def fetch_content(url, redirects_remaining: MAX_REDIRECTS)
      if redirects_remaining <= 0
        return { success: false, error: "Too many redirects" }
      end

      uri = URI.parse(url)
      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = (uri.scheme == "https")
      http.open_timeout = OPEN_TIMEOUT
      http.read_timeout = READ_TIMEOUT

      request = Net::HTTP::Get.new(uri.request_uri)
      request["User-Agent"] = USER_AGENT
      request["Accept"] = "image/avif,image/webp,image/apng,image/svg+xml,image/*,application/pdf,*/*;q=0.8"
      request["Accept-Language"] = "en-US,en;q=0.9"

      response = http.request(request)

      case response
      when Net::HTTPSuccess
        body = response.body

        # Enforce download size limit
        if body.bytesize > MAX_DOWNLOAD_BYTES
          return { success: false, error: "File too large (#{(body.bytesize / 1.megabyte.to_f).round(1)}MB, max #{MAX_DOWNLOAD_BYTES / 1.megabyte}MB)" }
        end

        { success: true, body: body, content_type: response.content_type }
      when Net::HTTPRedirection
        redirect_url = response["location"]
        # Resolve relative redirects
        redirect_url = URI.join(url, redirect_url).to_s if redirect_url && !redirect_url.start_with?("http")
        validate_url!(redirect_url)
        fetch_content(redirect_url, redirects_remaining: redirects_remaining - 1)
      else
        { success: false, error: "HTTP #{response.code}" }
      end
    end

    # ─────────────────────────────────────────────────────────
    # Output formatting
    # ─────────────────────────────────────────────────────────

    def format_results(results, urls)
      parts = []

      results.each_with_index do |result, i|
        label = urls.size > 1 ? "**Document #{i + 1}**: #{result[:url]}\n" : ""

        if result[:error]
          parts << "#{label}Error: #{result[:error]}"
          next
        end

        parts << label if label.present?

        if result[:visual_description].present?
          parts << "**Visual description**: #{result[:visual_description]}"
        end

        if result[:extracted_text].present?
          parts << "**Extracted text**:\n```\n#{result[:extracted_text]}\n```"
        else
          parts << "(No text found in this document)"
        end
      end

      parts.join("\n\n")
    end
  end
end
