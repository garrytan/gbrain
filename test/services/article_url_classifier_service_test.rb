# frozen_string_literal: true

require "test_helper"

class ArticleUrlClassifierServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub so we test the real filter_articles + identify_venues + classify_via_groq logic
    ArticleUrlClassifierService.any_instance.unstub(:filter_articles)
    ArticleUrlClassifierService.any_instance.unstub(:identify_venues)
    ArticleUrlClassifierService.any_instance.unstub(:classify_via_groq)

    @service = ArticleUrlClassifierService.new
    @results = [
      { url: "https://paulgraham.com/ds.html", title: "Do Things That Don't Scale", snippet: "One of the most common types of advice we give at Y Combinator is to do things that don't scale." },
      { url: "https://paulgraham.com/articles.html", title: "Essays", snippet: "How to Do Great Work Having Kids How to Lose Time and Money The Brand Age The Shape of the Essay Field" },
      { url: "https://paulgraham.com/startupideas.html", title: "How to Get Startup Ideas", snippet: "The way to get startup ideas is not to try to think of startup ideas." },
      { url: "https://en.wikipedia.org/wiki/Paul_Graham", title: "Paul Graham - Wikipedia", snippet: "Paul Graham is a computer scientist, essayist, and venture capitalist." }
    ]
  end

  # ─────────────────────────────────────────────────────────
  # filter_articles: happy path (injects test classifications to skip Groq API)
  # ─────────────────────────────────────────────────────────
  test "filter_articles removes non-article URLs and attaches reasons" do
    @service.test_classifications = [
      { index: 1, is_article: true, reason: "Essay about startup growth" },
      { index: 2, is_article: false, reason: "Index/listing page of all essays" },
      { index: 3, is_article: true, reason: "Essay about finding ideas" },
      { index: 4, is_article: false, reason: "Wikipedia biography page" }
    ]

    filtered = @service.filter_articles(@results)

    assert_equal 2, filtered.size
    assert_equal "https://paulgraham.com/ds.html", filtered[0][:url]
    assert_equal "Essay about startup growth", filtered[0][:classification_reason]
    assert_equal "https://paulgraham.com/startupideas.html", filtered[1][:url]
  end

  # ─────────────────────────────────────────────────────────
  # filter_articles: edge cases
  # ─────────────────────────────────────────────────────────
  test "filter_articles returns original on empty input" do
    assert_equal [], @service.filter_articles([])
  end

  test "filter_articles returns original for single result" do
    single = [{ url: "https://example.com/article", title: "Test" }]
    assert_equal single, @service.filter_articles(single)
  end

  test "filter_articles returns original when all classified as non-article (safety)" do
    @service.test_classifications = [
      { index: 1, is_article: false, reason: "Listing page" },
      { index: 2, is_article: false, reason: "Listing page" },
      { index: 3, is_article: false, reason: "Listing page" },
      { index: 4, is_article: false, reason: "Wikipedia page" }
    ]

    filtered = @service.filter_articles(@results)
    assert_equal 4, filtered.size, "Should return original when all classified as non-article"
  end

  test "filter_articles includes unclassified URLs (missing index)" do
    # Groq only classifies 3 of 4 URLs — #2 is missing from response
    @service.test_classifications = [
      { index: 1, is_article: true, reason: "Essay" },
      { index: 3, is_article: true, reason: "Essay" },
      { index: 4, is_article: false, reason: "Wikipedia" }
    ]

    filtered = @service.filter_articles(@results)
    # URLs 1, 2 (unclassified → included), 3 should be in results
    assert_equal 3, filtered.size
    urls = filtered.map { |r| r[:url] }
    assert_includes urls, "https://paulgraham.com/articles.html" # unclassified, included by default
  end

  # ─────────────────────────────────────────────────────────
  # filter_articles: graceful degradation
  # ─────────────────────────────────────────────────────────
  test "filter_articles returns original when classify_via_groq returns nil" do
    @service.test_classifications = nil

    result = @service.filter_articles(@results)
    assert_equal 4, result.size
  end

  # ─────────────────────────────────────────────────────────
  # identify_venues: happy path (Groq Maverick)
  # ─────────────────────────────────────────────────────────
  test "identify_venues returns venue URLs" do
    stub_groq_venues([
      { "url" => "https://paulgraham.com", "name" => "Paul Graham Essays" }
    ])

    venues = @service.identify_venues(@results, writer_name: "Paul Graham")

    assert_equal ["https://paulgraham.com"], venues
  end

  # ─────────────────────────────────────────────────────────
  # identify_venues: edge cases
  # ─────────────────────────────────────────────────────────
  test "identify_venues returns empty for empty results" do
    assert_equal [], @service.identify_venues([], writer_name: "Paul Graham")
  end

  test "identify_venues returns empty for blank writer name" do
    assert_equal [], @service.identify_venues(@results, writer_name: "")
  end

  # ─────────────────────────────────────────────────────────
  # identify_venues: graceful degradation
  # ─────────────────────────────────────────────────────────
  test "identify_venues returns empty on Groq failure" do
    Net::HTTP.any_instance.stubs(:request).raises(GroqApiClient::Error.new("API down"))

    venues = @service.identify_venues(@results, writer_name: "Paul Graham")
    assert_equal [], venues
  end

  test "identify_venues returns empty on API key missing" do
    Rails.application.credentials.stubs(:dig).with(:groq, :api_key).returns(nil)
    service = ArticleUrlClassifierService.new

    venues = service.identify_venues(@results, writer_name: "Paul Graham")
    assert_equal [], venues
  end

  private

  def stub_groq_venues(venues)
    response_body = {
      "choices" => [{
        "message" => {
          "tool_calls" => [{
            "function" => {
              "name" => "identify_venues",
              "arguments" => { "venues" => venues }.to_json
            }
          }]
        },
        "finish_reason" => "tool_calls"
      }]
    }
    http_response = stub(code: "200", body: response_body.to_json)
    Net::HTTP.any_instance.stubs(:request).returns(http_response)
  end
end
