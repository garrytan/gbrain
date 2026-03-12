# Extracts word-level and character-level bounding boxes from images
# using Google Cloud Vision DOCUMENT_TEXT_DETECTION.
#
# Returns normalized coordinates (0.0-1.0) with words grouped into
# horizontal text lanes for click-drag selection in the Highlighter UI.
#
# Usage:
#   service = GoogleVisionService.new(verbose: true)
#   result = service.detect_text(image_data: base64_string, image_width: 1200, image_height: 800)
#   # => { words: [...], lanes: [...], full_text: "..." }
#
class GoogleVisionService
  include VerboseLogging

  ENDPOINT = "https://vision.googleapis.com/v1/images:annotate"
  MAX_RETRIES = 3
  BASE_DELAY = 2

  class VisionError < StandardError; end
  class RateLimitError < VisionError; end
  class ApiKeyMissingError < VisionError; end

  # Lane grouping: words within this fraction of image height are same lane
  LANE_Y_TOLERANCE = 0.015

  def initialize(verbose: false)
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Detect text in an image, returning word/char bounding boxes grouped into lanes.
  #
  # @param image_data [String] base64-encoded image data
  # @param image_width [Integer] image width in pixels (for coordinate normalization)
  # @param image_height [Integer] image height in pixels (for coordinate normalization)
  # @return [Hash] { words: [...], lanes: [...], full_text: "..." }
  def detect_text(image_data:, image_width:, image_height:)
    raise ApiKeyMissingError, "Google Cloud Vision API key not configured" unless api_key.present?

    start_time = Time.current
    log "[GoogleVisionService].detect_text - #{image_width}x#{image_height}"

    response = call_api_with_retry(image_data)
    result = parse_response(response, image_width, image_height)

    duration_ms = ((Time.current - start_time) * 1000).round
    ApiUsageLog.track!(service: "vision", operation: "detect_text", duration_ms: duration_ms, status: "success",
                       correlation_id: Thread.current[:active_job_id], caller_class: "GoogleVisionService")

    result
  rescue => e
    duration_ms = ((Time.current - start_time) * 1000).round if start_time
    ApiUsageLog.track!(service: "vision", operation: "detect_text", duration_ms: duration_ms, status: "error",
                       error_class: e.class.name, correlation_id: Thread.current[:active_job_id],
                       caller_class: "GoogleVisionService")
    raise
  end

  private

  def api_key
    @api_key ||= Rails.application.credentials.dig(:google_cloud, :vision_api_key) ||
                 ENV["GOOGLE_CLOUD_VISION_API_KEY"]
  end

  def call_api_with_retry(image_data)
    retries = 0

    begin
      call_api(image_data)
    rescue RateLimitError
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * (2**(retries - 1))
        indent do
          log "[GoogleVisionService].detect_text - rate limited, retry #{retries}/#{MAX_RETRIES} in #{delay}s"
        end
        sleep(delay)
        retry
      else
        raise VisionError, "Rate limit exceeded after #{MAX_RETRIES} retries"
      end
    rescue Faraday::TimeoutError
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * retries
        indent do
          log "[GoogleVisionService].detect_text - timeout, retry #{retries}/#{MAX_RETRIES} in #{delay}s"
        end
        sleep(delay)
        retry
      else
        raise VisionError, "Timeout after #{MAX_RETRIES} retries"
      end
    end
  end

  def call_api(image_data)
    conn = Faraday.new do |f|
      f.request :json
      f.response :json
      f.adapter Faraday.default_adapter
      f.options.timeout = 60
      f.options.open_timeout = 15
    end

    response = conn.post(ENDPOINT) do |req|
      req.headers["Content-Type"] = "application/json"
      req.params["key"] = api_key
      req.body = {
        requests: [{
          image: { content: image_data },
          features: [{ type: "DOCUMENT_TEXT_DETECTION" }]
        }]
      }
    end

    case response.status
    when 200
      response.body
    when 429
      raise RateLimitError, "Rate limited by Google Cloud Vision API"
    when 401, 403
      raise VisionError, "Authentication error: #{response.status}"
    else
      raise VisionError, "API error: #{response.status} - #{response.body}"
    end
  end

  def parse_response(response, image_width, image_height)
    responses = response["responses"]
    return empty_result if responses.blank?

    annotation = responses[0]["fullTextAnnotation"]
    return empty_result if annotation.blank?

    full_text = annotation["text"] || ""
    words = extract_words(annotation, image_width, image_height)
    lanes = group_into_lanes(words)

    indent do
      log "[GoogleVisionService].detect_text - #{words.size} words, #{lanes.size} lanes"
    end

    { words: words, lanes: lanes, full_text: full_text }
  end

  def extract_words(annotation, image_width, image_height)
    words = []

    (annotation["pages"] || []).each do |page|
      (page["blocks"] || []).each do |block|
        (block["paragraphs"] || []).each do |paragraph|
          (paragraph["words"] || []).each do |word|
            word_text = (word["symbols"] || []).map { |s| s["text"] }.join
            word_bbox = normalize_bbox(word["boundingBox"], image_width, image_height)
            next unless word_bbox

            chars = (word["symbols"] || []).map do |symbol|
              char_bbox = normalize_bbox(symbol["boundingBox"], image_width, image_height)
              next unless char_bbox
              { text: symbol["text"], bbox: char_bbox }
            end.compact

            words << { text: word_text, bbox: word_bbox, chars: chars }
          end
        end
      end
    end

    words
  end

  # Normalize bounding box vertices to 0.0-1.0 relative coordinates
  def normalize_bbox(bounding_box, image_width, image_height)
    return nil unless bounding_box && bounding_box["vertices"]

    vertices = bounding_box["vertices"]
    return nil if vertices.size < 4

    xs = vertices.map { |v| (v["x"] || 0).to_f }
    ys = vertices.map { |v| (v["y"] || 0).to_f }

    x_min = xs.min / image_width
    y_min = ys.min / image_height
    x_max = xs.max / image_width
    y_max = ys.max / image_height

    {
      x: x_min.clamp(0.0, 1.0),
      y: y_min.clamp(0.0, 1.0),
      w: (x_max - x_min).clamp(0.0, 1.0),
      h: (y_max - y_min).clamp(0.0, 1.0)
    }
  end

  # Group words into horizontal text lanes by y-center proximity.
  # Words with similar vertical centers are on the same line.
  def group_into_lanes(words)
    return [] if words.empty?

    # Sort words by y-center
    indexed_words = words.each_with_index.map do |word, idx|
      y_center = word[:bbox][:y] + word[:bbox][:h] / 2.0
      { index: idx, y_center: y_center, word: word }
    end.sort_by { |w| w[:y_center] }

    # Cluster into lanes
    lanes = []
    current_lane = [indexed_words.first]

    indexed_words[1..].each do |iw|
      if (iw[:y_center] - current_lane.last[:y_center]).abs <= LANE_Y_TOLERANCE
        current_lane << iw
      else
        lanes << build_lane(current_lane)
        current_lane = [iw]
      end
    end
    lanes << build_lane(current_lane)

    lanes
  end

  def build_lane(lane_words)
    # Sort words within lane by x position
    sorted = lane_words.sort_by { |iw| iw[:word][:bbox][:x] }
    word_indices = sorted.map { |iw| iw[:index] }

    y_tops = sorted.map { |iw| iw[:word][:bbox][:y] }
    y_bottoms = sorted.map { |iw| iw[:word][:bbox][:y] + iw[:word][:bbox][:h] }

    {
      y_top: y_tops.min,
      y_bottom: y_bottoms.max,
      word_indices: word_indices
    }
  end

  def empty_result
    { words: [], lanes: [], full_text: "" }
  end
end
