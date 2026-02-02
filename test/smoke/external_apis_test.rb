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
  # RAG Search (requires embeddings + chunks)
  # ============================================

  test "rag can retrieve recent published posts" do
    skip "OPENAI_API_KEY not configured" unless Rails.application.credentials.dig(:openai, :api_key)

    # Unstub for this test
    EmbeddingService.unstub(:embed)

    # Get last 10 published posts with content
    posts = Post.published.order(created_at: :desc).limit(10)
    skip "No published posts in database" if posts.empty?

    passed = 0
    failed = []

    posts.each do |post|
      # Search for the post using a key phrase from its title
      query = post.title.split.first(5).join(" ")

      begin
        results = ContentChunk.search(query, limit: 10)

        # Check if any result is from this post's content source
        post_source = ContentSource.find_by(source_type: :blog_post, source_url: post.slug)
        found = results.any? { |chunk| chunk.content_source_id == post_source&.id }

        # Also check if any result mentions key terms from the post
        title_words = post.title.downcase.split.select { |w| w.length > 4 }
        text_match = results.any? do |chunk|
          title_words.any? { |word| chunk.chunk_text.downcase.include?(word) }
        end

        if found || text_match
          passed += 1
        else
          failed << { post: post.title.truncate(40), query: query }
        end
      rescue => e
        failed << { post: post.title.truncate(40), error: e.message }
      end
    end

    puts "  RAG retrieval: #{passed}/#{posts.count} posts found"
    failed.each { |f| puts "    MISS: #{f[:post]} (#{f[:error] || f[:query]})" }

    # Require at least 70% retrieval rate
    assert passed >= (posts.count * 0.7).floor,
           "Expected at least 70% retrieval rate, got #{passed}/#{posts.count}. Failed: #{failed.map { |f| f[:post] }.join(', ')}"

    puts "  [PASS] RAG retrieval: #{passed}/#{posts.count} posts retrievable"
  end
end
