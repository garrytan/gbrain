require "test_helper"

class Api::ArticlesControllerTest < ActionDispatch::IntegrationTest
  API_KEY = "test-article-submission-key-12345"

  setup do
    original_credentials = Rails.application.credentials
    mock_credentials = Object.new
    mock_credentials.define_singleton_method(:dig) do |*args|
      if args == [:api, :article_submission_key]
        API_KEY
      else
        original_credentials.dig(*args)
      end
    end
    Rails.application.stubs(:credentials).returns(mock_credentials)
  end

  # ─────────────────────────────────────────────────────────
  # Success cases
  # ─────────────────────────────────────────────────────────

  test "creates article with valid API key" do
    assert_difference "ContentSource.count", 1 do
      post_article(url: "https://sfchronicle.com/test-article-#{SecureRandom.hex(4)}", content: "Full article text here.")
    end

    assert_response :created
    body = JSON.parse(response.body)
    assert_equal "created", body["status"]
    assert body["content_source_id"].present?

    source = ContentSource.find(body["content_source_id"])
    assert_equal :article, source.source_type.to_sym
    assert_equal "Full article text here.", source.raw_content
  end

  test "creates article with all optional fields" do
    url = "https://sfchronicle.com/full-fields-#{SecureRandom.hex(4)}"

    post_article(
      url: url,
      content: "Article content",
      title: "SF Housing Crisis",
      author: "Jane Reporter",
      published_at: "2026-02-13T10:00:00Z",
      metadata: { og_image: "https://example.com/image.jpg" }
    )

    assert_response :created
    source = ContentSource.find(JSON.parse(response.body)["content_source_id"])
    assert_equal "SF Housing Crisis", source.title
    assert_equal "Jane Reporter", source.author
    assert_not_nil source.published_at
    assert_equal "https://example.com/image.jpg", source.metadata["og_image"]
  end

  test "associates article with publication by slug" do
    org = Organization.create!(name: "Test Pub Org #{SecureRandom.hex(4)}", gl_affinity_score: -10)
    pub = Publication.create!(
      name: "Test Chronicle",
      slug: "test-chronicle-#{SecureRandom.hex(4)}",
      root_url: "https://testchronicle.com",
      source_type: "article",
      organization: org
    )

    post_article(
      url: "https://testchronicle.com/article-#{SecureRandom.hex(4)}",
      content: "Content here",
      publication_slug: pub.slug
    )

    assert_response :created
    source = ContentSource.find(JSON.parse(response.body)["content_source_id"])
    assert_equal pub.id, source.publication_id
    assert_equal org.id, source.organization_id
  end

  test "creates article without publication when slug not found" do
    post_article(
      url: "https://unknown-pub.com/article-#{SecureRandom.hex(4)}",
      content: "Content here",
      publication_slug: "nonexistent-slug"
    )

    assert_response :created
    source = ContentSource.find(JSON.parse(response.body)["content_source_id"])
    assert_nil source.publication_id
  end

  test "enqueues ArticleProcessingJob after creation" do
    assert_enqueued_with(job: ArticleProcessingJob) do
      post_article(url: "https://example.com/job-test-#{SecureRandom.hex(4)}", content: "Content")
    end
  end

  # ─────────────────────────────────────────────────────────
  # Idempotency
  # ─────────────────────────────────────────────────────────

  test "returns already_exists for duplicate URL" do
    url = "https://sfchronicle.com/duplicate-#{SecureRandom.hex(4)}"
    existing = ContentSource.create!(
      source_url: url,
      source_type: :article,
      raw_content: "Existing content"
    )

    assert_no_difference "ContentSource.count" do
      post_article(url: url, content: "New content")
    end

    assert_response :ok
    body = JSON.parse(response.body)
    assert_equal "already_exists", body["status"]
    assert_equal existing.id, body["content_source_id"]
  end

  # ─────────────────────────────────────────────────────────
  # Auth
  # ─────────────────────────────────────────────────────────

  test "returns 401 without authorization header" do
    post api_articles_path,
      params: { url: "https://example.com/test", content: "Content" },
      headers: { "Content-Type" => "application/json" },
      as: :json

    assert_response :unauthorized
    assert_equal "Unauthorized", JSON.parse(response.body)["message"]
  end

  test "returns 401 with invalid API key" do
    post api_articles_path,
      params: { url: "https://example.com/test", content: "Content" },
      headers: {
        "Content-Type" => "application/json",
        "Authorization" => "Bearer wrong-key"
      },
      as: :json

    assert_response :unauthorized
  end

  test "returns 401 when no API key configured" do
    # Re-stub credentials to return nil for the API key
    original_credentials = Rails.application.credentials
    mock_credentials = Object.new
    mock_credentials.define_singleton_method(:dig) do |*args|
      if args == [:api, :article_submission_key]
        nil
      else
        original_credentials.dig(*args)
      end
    end
    Rails.application.stubs(:credentials).returns(mock_credentials)

    post api_articles_path,
      params: { url: "https://example.com/test", content: "Content" },
      headers: {
        "Content-Type" => "application/json",
        "Authorization" => "Bearer #{API_KEY}"
      },
      as: :json

    assert_response :unauthorized
  end

  # ─────────────────────────────────────────────────────────
  # Validation
  # ─────────────────────────────────────────────────────────

  test "returns 422 when url is missing" do
    post_article(url: "", content: "Content")

    assert_response :unprocessable_entity
    assert_equal "url and content are required", JSON.parse(response.body)["message"]
  end

  test "returns 422 when content is missing" do
    post_article(url: "https://example.com/test", content: "")

    assert_response :unprocessable_entity
    assert_equal "url and content are required", JSON.parse(response.body)["message"]
  end

  # ─────────────────────────────────────────────────────────
  # Rate limiting
  # ─────────────────────────────────────────────────────────

  test "returns 429 when rate limit exceeded" do
    Rails.cache.stubs(:increment).returns(61)

    post_article(url: "https://example.com/rate-test", content: "Content")

    assert_response :too_many_requests
    assert_includes JSON.parse(response.body)["message"], "Rate limit"
  end

  private

  def post_article(**params)
    post api_articles_path,
      params: params,
      headers: {
        "Content-Type" => "application/json",
        "Authorization" => "Bearer #{API_KEY}"
      },
      as: :json
  end
end
