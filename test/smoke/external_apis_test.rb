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

    # Fetch recent tweets from a known active account
    tweets = service.fetch_user_tweets("garrytan", max_results: 5)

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

    # SF City Hall address
    result = service.lookup("1 Dr Carlton B Goodlett Pl, San Francisco, CA 94102")

    assert result.present?, "Expected district result"

    puts "  [PASS] Cicero: #{result.inspect.truncate(100)}"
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
end
