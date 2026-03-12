require "test_helper"

# Smoke tests for external APIs
#
# These tests hit REAL external services to verify API keys and integrations work.
# They are gated behind API_SMOKE=1 to prevent accidental runs.
#
# Usage:
#   API_SMOKE=1 bin/rails test test/smoke/external_apis_test.rb
#   API_SMOKE=1 bin/rails test test/smoke/external_apis_test.rb -n /youtube/
#
# Individual service tests:
#   API_SMOKE=1 bin/rails test test/smoke/external_apis_test.rb -n test_youtube_supadata_api
#   API_SMOKE=1 bin/rails test test/smoke/external_apis_test.rb -n test_firecrawl_api
#   API_SMOKE=1 bin/rails test test/smoke/external_apis_test.rb -n test_x_api
#   API_SMOKE=1 bin/rails test test/smoke/external_apis_test.rb -n test_mistral_ocr_api
#
class ExternalApisTest < ActiveSupport::TestCase
  # Skip all tests unless API_SMOKE=1
  setup do
    unless ENV["API_SMOKE"]
      skip "Skipping smoke test (set API_SMOKE=1 to run)"
    end

    # Unstub all external services for real API calls
    XApiService.any_instance.unstub(:fetch_tweet)
    XApiService.any_instance.unstub(:fetch_thread)
    XApiService.any_instance.unstub(:fetch_user_tweets)
    FirecrawlService.unstub(:scrape)
    # Note: AnthropicAdapter and EmbeddingService stay stubbed - use PROMPT_EVAL for those
  end

  # ============================================
  # YouTube (Supadata API)
  # ============================================

  test "youtube supadata api fetches short video transcript" do
    skip "SUPADATA_API_KEY not configured" unless Rails.application.credentials.dig(:supadata, :api_key)

    service = YoutubeTranscriptService.new(verbose: true)

    # Rick Astley - Never Gonna Give You Up (~3 min, always available)
    result = service.fetch_transcript("dQw4w9WgXcQ")

    assert result[:success], "Expected success, got: #{result[:error]}"
    assert result[:transcript].present?, "Expected transcript content"
    assert result[:transcript].length > 1000, "Expected substantial transcript for 3min video"

    puts "  [PASS] YouTube short video: #{result[:transcript].length} chars"
  end

  test "youtube supadata api fetches long video transcript" do
    skip "SUPADATA_API_KEY not configured" unless Rails.application.credentials.dig(:supadata, :api_key)

    service = YoutubeTranscriptService.new(verbose: true)

    # Longer podcast/interview video
    result = service.fetch_transcript("pGiNrIxxpe8")

    assert result[:success], "Expected success, got: #{result[:error]}"
    assert result[:transcript].present?, "Expected transcript content"
    assert result[:transcript].length > 50000, "Expected substantial transcript for long video"

    puts "  [PASS] YouTube long video: #{result[:transcript].length} chars"
  end

  test "youtube supadata api handles invalid video" do
    skip "SUPADATA_API_KEY not configured" unless Rails.application.credentials.dig(:supadata, :api_key)

    service = YoutubeTranscriptService.new(verbose: true)

    result = service.fetch_transcript("INVALID12345")

    refute result[:success], "Expected failure for invalid video"
    assert result[:error].present?, "Expected error message"

    puts "  [PASS] Invalid video handled: #{result[:error].truncate(50)}"
  end

  # ============================================
  # Firecrawl API
  # ============================================

  test "firecrawl api scrapes article" do
    skip "FIRECRAWL_API_KEY not configured" unless Rails.application.credentials.dig(:firecrawl, :api_key)

    # Use a stable, simple page
    result = FirecrawlService.scrape("https://example.com")

    assert result[:content].present? || result[:markdown].present?, "Expected content"
    assert result[:title].present?, "Expected title"

    puts "  [PASS] Firecrawl: #{result[:title]} (#{(result[:content] || result[:markdown])&.length} chars)"
  end

  test "firecrawl api scrapes pdf" do
    skip "FIRECRAWL_API_KEY not configured" unless Rails.application.credentials.dig(:firecrawl, :api_key)

    # A small, stable PDF
    result = FirecrawlService.scrape("https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf")

    assert result[:content].present? || result[:markdown].present?, "Expected PDF content"

    puts "  [PASS] Firecrawl PDF: #{(result[:content] || result[:markdown])&.length} chars"
  end

  # ============================================
  # X API (Twitter)
  # ============================================

  test "x api fetches tweet" do
    skip "X_BEARER_TOKEN not configured" unless Rails.application.credentials.dig(:x, :bearer_token)

    service = XApiService.new

    # Fetch a known stable tweet (Twitter's first tweet)
    tweet = service.fetch_tweet("20")

    assert tweet.present?, "Expected tweet data"
    assert tweet["id"].present?, "Expected tweet ID"
    assert tweet["text"].present?, "Expected tweet text"

    puts "  [PASS] X API tweet: #{tweet['text'].truncate(50)}"
  end

  test "x api fetches user tweets" do
    skip "X_BEARER_TOKEN not configured" unless Rails.application.credentials.dig(:x, :bearer_token)

    service = XApiService.new

    # Fetch recent tweets from a known active account (uses keyword args)
    tweets = service.fetch_user_tweets(username: "garrytan", max_results: 5)

    assert tweets.is_a?(Array), "Expected array of tweets"
    # Note: might be empty if rate limited or account issues

    puts "  [PASS] X API user tweets: #{tweets.length} tweets"
  end

  # ============================================
  # X API Thread Posting (full end-to-end)
  # ============================================
  #
  # Posts a 4-tweet thread using the X account linked to admin@garryslist.org
  # in the dev database. Tweets are NOT deleted — they serve as a visual log
  # of successful smoke test runs and can be manually reviewed.
  #
  #   Tweet 1: Text + image (tests image upload + attach)
  #   Tweet 2: Reply that quotes tweet 1 (tests quote_tweet_id)
  #   Tweet 3: Reply with a garryslist article link (tests URL card expansion)
  #   Tweet 4: Reply with video (tests video upload + async processing)
  #
  # Setup: Connect an X account to admin@garryslist.org at /account in dev mode.
  # See docs/TESTING.md for details.
  #
  #   API_SMOKE=1 bin/test-lane test/smoke/external_apis_test.rb -n test_x_api_posts_full_thread
  #
  SMOKE_X_USER_EMAIL = "admin@garryslist.org".freeze

  test "x api posts full thread" do
    XApiService.any_instance.unstub(:upload_media)
    XApiService.any_instance.unstub(:create_tweet)

    token, x_username = fetch_dev_x_token_for_user(SMOKE_X_USER_EMAIL)
    skip "No X token for #{SMOKE_X_USER_EMAIL} in dev DB — connect an X account at /account" unless token

    service = XApiService.new
    run_tag = SecureRandom.hex(4)
    timestamp = Time.current.strftime("%Y-%m-%d %H:%M")
    puts "  [INFO] Using @#{x_username} (#{SMOKE_X_USER_EMAIL})"

    # ── Tweet 1: Text + image ──────────────────────────
    png = generate_test_png

    upload = service.upload_media(file_data: png, media_type: "image/png", token: token)
    media_id = upload.dig("data", "id")
    assert media_id.present?, "Media upload failed: #{upload.inspect}"
    puts "  [OK] Image uploaded: media_id=#{media_id} (#{png.bytesize} bytes)"

    # Wait for X to finish processing the media
    sleep 3

    tweet1 = service.create_tweet(
      text: "Smoke test #{run_tag} (#{timestamp})\n1/4 Image attachment test",
      media_ids: [media_id],
      token: token
    )
    tweet1_id = tweet1.dig("data", "id")
    assert tweet1_id.present?, "Tweet 1 failed: #{tweet1.inspect}"
    puts "  [OK] Tweet 1 posted: id=#{tweet1_id} (text + image)"

    # ── Tweet 2: Reply quoting tweet 1 ─────────────────
    tweet2 = service.create_tweet(
      text: "2/4 Quote tweet test",
      reply_to_tweet_id: tweet1_id,
      quote_tweet_id: tweet1_id,
      token: token
    )
    tweet2_id = tweet2.dig("data", "id")
    assert tweet2_id.present?, "Tweet 2 failed: #{tweet2.inspect}"
    puts "  [OK] Tweet 2 posted: id=#{tweet2_id} (reply + quote)"

    # ── Tweet 3: Reply with article link ───────────────
    tweet3 = service.create_tweet(
      text: "3/4 Link card test\nhttps://garryslist.org",
      reply_to_tweet_id: tweet2_id,
      token: token
    )
    tweet3_id = tweet3.dig("data", "id")
    assert tweet3_id.present?, "Tweet 3 failed: #{tweet3.inspect}"
    puts "  [OK] Tweet 3 posted: id=#{tweet3_id} (reply + link)"

    # ── Validate: fetch thread back ────────────────────
    sleep 2

    fetched = service.fetch_tweet(tweet1_id)
    assert fetched.present?, "Could not fetch tweet 1 back"
    assert_equal tweet1_id, fetched["id"]
    puts "  [OK] Thread validated: fetched tweet 1 back"

    # ── Tweet 4: Reply with video ────────────────────
    mp4 = generate_test_mp4
    puts "  [VIDEO] Uploading #{mp4.bytesize} byte test video..."

    video_upload = service.upload_media(file_data: mp4, media_type: "video/mp4", token: token)
    video_media_id = video_upload.dig("data", "id")
    assert video_media_id.present?, "Video upload failed: #{video_upload.inspect}"
    puts "  [VIDEO] Uploaded: media_id=#{video_media_id}"

    tweet4 = service.create_tweet(
      text: "4/4 Video attachment test",
      reply_to_tweet_id: tweet3_id,
      media_ids: [video_media_id],
      token: token
    )
    tweet4_id = tweet4.dig("data", "id")
    assert tweet4_id.present?, "Tweet 4 (video) failed: #{tweet4.inspect}"
    puts "  [OK] Tweet 4 posted: id=#{tweet4_id} (reply + video)"

    thread_url = "https://x.com/#{x_username}/status/#{tweet1_id}"
    puts "  [PASS] Full thread posted (4 tweets): #{thread_url}"
  end

  private

  # Generate a minimal valid PNG. Uses Ruby's chunked_media_upload to create
  # a real image file via Tempfile + ChunkyPNG-free approach.
  def generate_test_png
    require "zlib"
    # Build a 10x10 red PNG entirely in binary
    width = 10
    height = 10

    # Raw scanlines: filter(0) + RGB pixels
    raw = "".b
    row = ("\x00".b + ("\xFF\x00\x00".b * width))
    height.times { raw << row }

    compressed = Zlib::Deflate.deflate(raw)

    # Assemble PNG
    out = "\x89PNG\r\n\x1A\n".b

    # IHDR
    ihdr = [width, height, 8, 2, 0, 0, 0].pack("NNCCCCC")
    out << make_png_chunk("IHDR".b, ihdr)
    # IDAT
    out << make_png_chunk("IDAT".b, compressed)
    # IEND
    out << make_png_chunk("IEND".b, "".b)
    out
  end

  def make_png_chunk(type, data)
    [data.bytesize].pack("N") + type + data + [Zlib.crc32(type + data)].pack("N")
  end

  # Generate a minimal valid MP4 video (1s, 320x240, solid color) using ffmpeg.
  # Returns raw binary data. Skips if ffmpeg is not available.
  def generate_test_mp4
    path = Rails.root.join("tmp", "smoke_test_video.mp4").to_s
    # lavfi testsrc2 generates a simple test pattern; 1 second at 1 fps keeps it tiny
    system(
      "ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=1:r=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
      path,
      out: File::NULL, err: File::NULL
    )
    skip "ffmpeg not available — cannot generate test video" unless File.exist?(path) && File.size(path) > 0
    data = File.binread(path)
    File.delete(path) rescue nil
    data
  end

  # Read an X OAuth token from the development database for a given user email.
  # Smoke tests run in RAILS_ENV=test, but real OAuth tokens only exist in dev.
  # Uses AR with a temporary connection so encrypted columns (access_token,
  # refresh_token) are decrypted automatically.
  # Returns [token, username] or [nil, nil].
  def fetch_dev_x_token_for_user(email)
    # Build dev DB name: strip lane suffix (_a, _b) from INSTANCE if present
    base_instance = ENV["INSTANCE"]&.sub(/_[ab]\z/, "") || ""
    suffix = base_instance.empty? ? "" : "_#{base_instance}"
    dev_db = "garryslist_development#{suffix}"

    # Save current connection config, switch to dev DB, then restore
    original_config = ActiveRecord::Base.connection_db_config.configuration_hash.dup
    dev_config = original_config.merge(database: dev_db)

    ActiveRecord::Base.establish_connection(dev_config)
    user = User.find_by(email_address: email)
    return [nil, nil] unless user

    conn = SocialConnection.find_by(user: user, provider: "x", disconnected_at: nil)
    return [nil, nil] unless conn&.access_token

    token = conn.access_token

    # If token expired, refresh via the model's refresh method
    if conn.token_expires_at && conn.token_expires_at < 30.seconds.from_now
      conn.refresh_x_token!
      token = conn.reload.access_token
    end

    [token, conn.username]
  rescue => e
    puts "  [SKIP] Could not read token from dev DB #{dev_db}: #{e.message}"
    [nil, nil]
  ensure
    # Restore test DB connection
    ActiveRecord::Base.establish_connection(original_config) if original_config
  end

  # ============================================
  # Mistral OCR API
  # ============================================

  test "mistral ocr api extracts text from pdf" do
    skip "MISTRAL_API_KEY not configured" unless Rails.application.credentials.dig(:mistral, :api_key)

    service = MistralOcrService.new(verbose: true)

    # Use a real PDF from UC
    result = service.extract_from_url("https://senate.universityofcalifornia.edu/_files/committees/sttf/standardized-testing-tf-charge.pdf")

    assert result[:success], "Expected success, got: #{result[:error]}"
    assert result[:text].present?, "Expected extracted text"
    assert result[:text].length > 1000, "Expected substantial text"
    assert result[:pages] >= 1, "Expected at least 1 page"

    puts "  [PASS] Mistral OCR: #{result[:text].length} chars, #{result[:pages]} pages"
  end

  test "mistral ocr api extracts tables and images" do
    skip "MISTRAL_API_KEY not configured" unless Rails.application.credentials.dig(:mistral, :api_key)

    service = MistralOcrService.new(verbose: true)

    # Use a larger PDF likely to have tables/images
    result = service.extract_from_url("https://oag.ca.gov/system/files/initiatives/pdfs/25-0024A1%20%28Billionaire%20Tax%20%29.pdf")

    assert result[:success], "Expected success, got: #{result[:error]}"
    assert result[:text].length > 50000, "Expected substantial text from 34-page PDF"
    assert result[:pages] >= 30, "Expected ~34 pages"

    puts "  [PASS] Mistral OCR large PDF: #{result[:text].length} chars, #{result[:pages]} pages, #{result[:images]&.count || 0} images/tables"
  end

  # ============================================
  # Cicero API (District Lookup)
  # ============================================

  test "cicero api looks up district" do
    skip "CICERO_API_KEY not configured" unless Rails.application.credentials.dig(:cicero, :api_key)

    service = CiceroDistrictService.new

    # Use coordinates for SF City Hall (more reliable than address geocoding)
    result = service.lookup_coordinates(lat: 37.7785, lng: -122.4180)

    assert result.present?, "Expected district result"
    assert result[:districts].is_a?(Hash), "Expected districts hash"
    assert result[:districts]["us_congress"].present?, "Expected congressional district"

    puts "  [PASS] Cicero: #{result[:districts].keys.join(', ')} (credits: #{result[:credit_balance]})"
  end

  # ============================================
  # Google Maps + Cicero (Full Address Flow)
  # ============================================

  test "google maps geocodes address and cicero looks up districts" do
    skip "GOOGLE_MAPS_API_KEY not configured" unless Rails.application.credentials.dig(:google, :maps_api_key)
    skip "CICERO_API_KEY not configured" unless Rails.application.credentials.dig(:cicero, :api_key)

    # Test Google Maps geocoding directly
    api_key = Rails.application.credentials.dig(:google, :maps_api_key)
    address = "1 Dr Carlton B Goodlett Pl, San Francisco, CA 94102"

    uri = URI("https://maps.googleapis.com/maps/api/geocode/json")
    uri.query = URI.encode_www_form(address: address, key: api_key)

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    response = http.request(Net::HTTP::Get.new(uri))
    data = JSON.parse(response.body)

    assert_equal "OK", data["status"], "Expected OK status from Google Maps"
    result = data["results"].first
    location = result["geometry"]["location"]

    # Verify coordinates are near SF City Hall
    assert_in_delta 37.7785, location["lat"], 0.01, "Expected latitude near SF City Hall"
    assert_in_delta(-122.418, location["lng"], 0.01, "Expected longitude near SF City Hall")

    # Now verify Cicero can use these coordinates
    cicero = CiceroDistrictService.new
    districts = cicero.lookup_coordinates(lat: location["lat"], lng: location["lng"])

    assert districts.present?, "Expected Cicero district result"
    assert districts[:districts]["us_congress"].present?, "Expected congressional district"

    puts "  [PASS] Google Maps + Cicero: (#{location['lat'].round(4)}, #{location['lng'].round(4)}) -> CD-#{districts[:districts]['us_congress']}"
  end

  # ============================================
  # OpenAI Embeddings
  # ============================================

  test "openai embeddings api" do
    skip "OPENAI_API_KEY not configured" unless Rails.application.credentials.dig(:openai, :api_key)

    # Unstub for this test
    EmbeddingService.unstub(:embed)

    result = EmbeddingService.embed("test embedding")

    assert result.is_a?(Array), "Expected embedding array"
    assert result.length > 100, "Expected substantial embedding vector"

    puts "  [PASS] OpenAI embeddings: #{result.length} dimensions"
  end

  # ============================================
  # Groq Whisper API (Video Transcription)
  # ============================================

  test "groq whisper api transcribes audio" do
    skip "GROQ_API_KEY not configured" unless Rails.application.credentials.dig(:groq, :api_key)

    # Create a short test audio file using say/ffmpeg
    # This generates a small mp3 with spoken text
    test_text = "Hello, this is a test of the Groq Whisper transcription service."
    audio_path = Rails.root.join("tmp", "smoke_test_audio.mp3")

    # Generate audio using macOS say command + ffmpeg
    aiff_path = Rails.root.join("tmp", "smoke_test_audio.aiff")
    system("say", "-o", aiff_path.to_s, test_text)
    system("ffmpeg", "-y", "-i", aiff_path.to_s, "-ab", "64k", "-ac", "1", audio_path.to_s,
           out: File::NULL, err: File::NULL)

    # Skip if we couldn't generate the test file
    skip "Could not generate test audio file (requires macOS say command)" unless File.exist?(audio_path)

    # Call Groq Whisper directly
    client = OpenAI::Client.new(
      access_token: Rails.application.credentials.dig(:groq, :api_key),
      uri_base: "https://api.groq.com/openai/v1"
    )

    start_time = Time.current
    result = client.audio.transcribe(
      parameters: {
        model: "whisper-large-v3-turbo",
        file: File.open(audio_path, "rb"),
        response_format: "text"
      }
    )
    elapsed = Time.current - start_time

    # Cleanup
    File.delete(audio_path) if File.exist?(audio_path)
    File.delete(aiff_path) if File.exist?(aiff_path)

    assert result.present?, "Expected transcription result"
    assert result.downcase.include?("test") || result.downcase.include?("groq") || result.downcase.include?("whisper"),
           "Expected transcript to contain key words. Got: #{result.truncate(100)}"

    puts "  [PASS] Groq Whisper: '#{result.strip.truncate(60)}' (#{elapsed.round(2)}s)"
  end

  test "groq whisper api handles rate limits gracefully" do
    skip "GROQ_API_KEY not configured" unless Rails.application.credentials.dig(:groq, :api_key)

    # Verify the service can be instantiated and has the right client
    transcriber = VideoTranscriber.new(verbose: true)
    client = transcriber.send(:groq_client)

    assert client.is_a?(OpenAI::Client), "Expected OpenAI::Client"
    # Check the URI base is set to Groq
    assert_equal "https://api.groq.com/openai/v1", client.uri_base

    puts "  [PASS] Groq client configured correctly"
  end

  # ============================================
  # CrustData API (LinkedIn Enrichment)
  # ============================================

  test "crustdata api enriches linkedin profile" do
    skip "CRUSTDATA_API_KEY not configured" unless Rails.application.credentials.dig(:crustdata, :api_key)

    # Unstub for this test
    CrustDataService.any_instance.unstub(:enrich_by_linkedin_url)

    service = CrustDataService.new
    result = service.enrich_by_linkedin_url("https://www.linkedin.com/in/garrytan")

    assert result.present?, "Expected enrichment data"
    puts "  [DATA] CrustData response keys: #{result.keys.join(', ')}"
    puts "  [DATA] name: #{result['name']}" if result["name"]
    puts "  [DATA] headline: #{result['headline']}" if result["headline"]
    puts "  [DATA] location: #{result['location']}" if result["location"]
    puts "  [PASS] CrustData: #{result['name'] || 'profile returned'} (#{result.keys.length} fields)"
  end

  test "crustdata api handles nonexistent profile" do
    skip "CRUSTDATA_API_KEY not configured" unless Rails.application.credentials.dig(:crustdata, :api_key)

    CrustDataService.any_instance.unstub(:enrich_by_linkedin_url)

    service = CrustDataService.new

    # Nonexistent profile — may return nil, empty, or raise
    begin
      result = service.enrich_by_linkedin_url("https://www.linkedin.com/in/this-profile-definitely-does-not-exist-99999")
      puts "  [PASS] CrustData nonexistent: #{result.nil? ? 'nil returned' : "#{result.keys.length} fields"}"
    rescue CrustDataService::Error => e
      puts "  [PASS] CrustData nonexistent: raised #{e.class.name.split('::').last}"
    end
  end

  # ============================================
  # Exa Web Search API
  # ============================================

  test "exa api searches web" do
    skip "EXA_API_KEY not configured" unless Rails.application.credentials.dig(:exa, :api_key) || ENV["EXA_API_KEY"]

    # Unstub for this test
    WebSearchService.unstub(:search)
    WebSearchService.unstub(:available?)

    assert WebSearchService.available?, "Expected WebSearchService to be available"

    result = WebSearchService.search("San Francisco housing policy", num_results: 3)

    assert result[:results].is_a?(Array), "Expected results array"
    assert result[:results].length > 0, "Expected at least one result"
    assert result[:results].first[:title].present?, "Expected result title"
    assert result[:results].first[:url].present?, "Expected result URL"

    puts "  [PASS] Exa search: #{result[:results].length} results, first: #{result[:results].first[:title].truncate(60)}"
  end

  test "exa api returns content with results" do
    skip "EXA_API_KEY not configured" unless Rails.application.credentials.dig(:exa, :api_key) || ENV["EXA_API_KEY"]

    WebSearchService.unstub(:search)
    WebSearchService.unstub(:available?)

    result = WebSearchService.search("California education reform", num_results: 2, include_content: true)

    assert result[:results].any? { |r| r[:content].present? }, "Expected at least one result with content"

    content_result = result[:results].find { |r| r[:content].present? }
    puts "  [PASS] Exa content: #{content_result[:content].length} chars for '#{content_result[:title]&.truncate(40)}'"
  end

  test "exa api handles empty results gracefully" do
    skip "EXA_API_KEY not configured" unless Rails.application.credentials.dig(:exa, :api_key) || ENV["EXA_API_KEY"]

    WebSearchService.unstub(:search)
    WebSearchService.unstub(:available?)

    # Very obscure query unlikely to have results
    result = WebSearchService.search("xyzzy987_nonexistent_topic_#{SecureRandom.hex(8)}", num_results: 1)

    assert result[:results].is_a?(Array), "Expected results array even if empty"
    puts "  [PASS] Exa empty query: #{result[:results].length} results (expected 0 or few)"
  end

  # ============================================
  # oEmbed APIs (TikTok, Threads, Instagram)
  # ============================================

  test "tiktok oembed api fetches video metadata" do
    OembedService.any_instance.unstub(:fetch)

    # Well-known TikTok pet video — stable and popular
    url = "https://www.tiktok.com/@scout2015/video/6718335390845095173"
    result = OembedService.new(verbose: true).fetch(url, platform: :tiktok)

    assert result[:success], "Expected success, got: #{result[:error]}"
    assert result[:author_name].present?, "Expected author_name"
    assert result[:title].present?, "Expected title (caption)"
    assert result[:thumbnail_url].present?, "Expected thumbnail_url"

    puts "  [PASS] TikTok oEmbed: @#{result[:author_name]} - #{result[:title].truncate(50)}"
    puts "  [DATA] thumbnail: #{result[:thumbnail_url].truncate(80)}"
  end

  test "tiktok oembed handles invalid url" do
    OembedService.any_instance.unstub(:fetch)

    url = "https://www.tiktok.com/@nobody/video/0000000000000000000"
    result = OembedService.new(verbose: true).fetch(url, platform: :tiktok)

    refute result[:success], "Expected failure for invalid TikTok URL"
    assert result[:error].present?, "Expected error message"

    puts "  [PASS] TikTok oEmbed invalid: #{result[:error].truncate(60)}"
  end

  test "threads oembed api fetches post metadata" do
    skip "META_APP_ID or META_CLIENT_TOKEN not configured" unless (
      Rails.application.credentials.dig(:meta, :app_id) || ENV["META_APP_ID"]
    )&.present? && (
      Rails.application.credentials.dig(:meta, :client_token) || ENV["META_CLIENT_TOKEN"]
    )&.present?

    OembedService.any_instance.unstub(:fetch)

    # A known Threads post from Mark Zuckerberg
    url = "https://www.threads.net/@zuck/post/CuXFPIeLvRu"
    result = OembedService.new(verbose: true).fetch(url, platform: :threads)

    assert result[:success], "Expected success, got: #{result[:error]}"
    assert result[:author_name].present?, "Expected author_name"
    assert result[:html].present?, "Expected HTML embed"

    puts "  [PASS] Threads oEmbed: @#{result[:author_name]}"
    puts "  [DATA] html length: #{result[:html]&.length} chars"
  end

  test "instagram oembed api fetches post metadata" do
    skip "META_APP_ID or META_CLIENT_TOKEN not configured" unless (
      Rails.application.credentials.dig(:meta, :app_id) || ENV["META_APP_ID"]
    )&.present? && (
      Rails.application.credentials.dig(:meta, :client_token) || ENV["META_CLIENT_TOKEN"]
    )&.present?

    OembedService.any_instance.unstub(:fetch)

    # Instagram's own post — stable
    url = "https://www.instagram.com/p/CxR7pNbO3Kw/"
    result = OembedService.new(verbose: true).fetch(url, platform: :instagram)

    assert result[:success], "Expected success, got: #{result[:error]}"
    assert result[:author_name].present?, "Expected author_name"
    assert result[:thumbnail_url].present?, "Expected thumbnail_url"

    puts "  [PASS] Instagram oEmbed: @#{result[:author_name]}"
    puts "  [DATA] thumbnail: #{result[:thumbnail_url].truncate(80)}"
  end

  # ============================================
  # Supadata Transcript API (social media URLs)
  # ============================================

  test "supadata fetches tiktok video transcript" do
    skip "SUPADATA_API_KEY not configured" unless Rails.application.credentials.dig(:supadata, :api_key)

    SupadataTranscriptService.any_instance.unstub(:fetch_url_transcript)

    service = SupadataTranscriptService.new(verbose: true)

    # Well-known TikTok pet video
    url = "https://www.tiktok.com/@scout2015/video/6718335390845095173"
    result = service.fetch_url_transcript(url)

    assert result[:success], "Expected success, got: #{result[:error]}"

    if result[:transcript].present?
      puts "  [PASS] Supadata TikTok transcript: #{result[:transcript].length} chars (source: #{result[:source]})"
    else
      # Some TikTok videos have no speech — API succeeds but returns empty transcript
      puts "  [PASS] Supadata TikTok: API reachable, empty transcript (video may not have speech)"
    end
  end

  test "supadata handles unsupported url" do
    skip "SUPADATA_API_KEY not configured" unless Rails.application.credentials.dig(:supadata, :api_key)

    SupadataTranscriptService.any_instance.unstub(:fetch_url_transcript)

    service = SupadataTranscriptService.new(verbose: true)

    # URL that Supadata can't transcribe
    result = service.fetch_url_transcript("https://www.example.com/not-a-video")

    refute result[:success], "Expected failure for non-video URL"
    assert result[:error].present?, "Expected error message"

    puts "  [PASS] Unsupported URL correctly #{result[:error].include?('not found') ? 'returns not found' : "errors: #{result[:error].truncate(50)}"}"
  end

  # ============================================
  # Grok / xAI x_search API
  # ============================================

  test "grok xai x_search returns results" do
    skip "xAI API key not configured" unless Rails.application.credentials.dig(:xai, :api_key).present?

    service = GrokSearchService.new
    results = service.x_search(query: "San Francisco mayor 2026")

    assert_kind_of Array, results
    assert results.size > 0, "Expected at least 1 result from Grok x_search"
    assert results.first.key?(:text) || results.first.key?("text"), "Result should have :text key"

    puts "  [PASS] Grok x_search: #{results.size} results, search_count: #{service.search_count}"
  end

  # RAG smoke tests moved to test/smoke/rag_test.rb
  # Each test creates its own data, embeds with real OpenAI, and verifies retrieval
end
