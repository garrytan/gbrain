require "test_helper"

class ArticleImageDownloaderTest < ActiveSupport::TestCase
  setup do
    @service = ArticleImageDownloader.new(verbose: false)
  end

  # extract_image_url tests
  test "extract_image_url returns ogImage from metadata" do
    article = ContentSource.new(
      metadata: { "ogImage" => "https://example.com/image.jpg" },
      source_url: "https://example.com/article"
    )

    result = @service.send(:extract_image_url, article)
    assert_equal "https://example.com/image.jpg", result
  end

  test "extract_image_url returns og:image from metadata" do
    article = ContentSource.new(
      metadata: { "og:image" => "https://example.com/og.jpg" },
      source_url: "https://example.com/article"
    )

    result = @service.send(:extract_image_url, article)
    assert_equal "https://example.com/og.jpg", result
  end

  test "extract_image_url returns twitter:image from metadata" do
    article = ContentSource.new(
      metadata: { "twitter:image" => "https://example.com/twitter.jpg" },
      source_url: "https://example.com/article"
    )

    result = @service.send(:extract_image_url, article)
    assert_equal "https://example.com/twitter.jpg", result
  end

  test "extract_image_url handles array values" do
    article = ContentSource.new(
      metadata: { "ogImage" => ["https://example.com/first.jpg", "https://example.com/second.jpg"] },
      source_url: "https://example.com/article"
    )

    result = @service.send(:extract_image_url, article)
    assert_equal "https://example.com/first.jpg", result
  end

  test "extract_image_url converts relative URLs to absolute" do
    article = ContentSource.new(
      metadata: { "ogImage" => "/images/photo.jpg" },
      source_url: "https://example.com/article/page"
    )

    result = @service.send(:extract_image_url, article)
    assert_equal "https://example.com/images/photo.jpg", result
  end

  test "extract_image_url returns nil for missing metadata" do
    article = ContentSource.new(
      metadata: {},
      source_url: "https://example.com/article"
    )

    result = @service.send(:extract_image_url, article)
    assert_nil result
  end

  test "extract_image_url returns nil for nil metadata" do
    article = ContentSource.new(
      metadata: nil,
      source_url: "https://example.com/article"
    )

    result = @service.send(:extract_image_url, article)
    assert_nil result
  end

  # extract_photo_credit tests
  test "extract_photo_credit returns photo_credit" do
    article = ContentSource.new(metadata: { "photo_credit" => "John Doe" })
    result = @service.send(:extract_photo_credit, article)
    assert_equal "John Doe", result
  end

  test "extract_photo_credit returns og:image:alt as fallback" do
    article = ContentSource.new(metadata: { "og:image:alt" => "Alt text credit" })
    result = @service.send(:extract_photo_credit, article)
    assert_equal "Alt text credit", result
  end

  test "extract_photo_credit returns nil for missing credits" do
    article = ContentSource.new(metadata: {})
    result = @service.send(:extract_photo_credit, article)
    assert_nil result
  end

  # guess_content_type tests
  test "guess_content_type returns image/jpeg for jpg" do
    assert_equal "image/jpeg", @service.send(:guess_content_type, "https://example.com/image.jpg")
  end

  test "guess_content_type returns image/jpeg for jpeg" do
    assert_equal "image/jpeg", @service.send(:guess_content_type, "https://example.com/image.jpeg")
  end

  test "guess_content_type returns image/png for png" do
    assert_equal "image/png", @service.send(:guess_content_type, "https://example.com/image.png")
  end

  test "guess_content_type returns image/gif for gif" do
    assert_equal "image/gif", @service.send(:guess_content_type, "https://example.com/image.gif")
  end

  test "guess_content_type returns image/webp for webp" do
    assert_equal "image/webp", @service.send(:guess_content_type, "https://example.com/image.webp")
  end

  test "guess_content_type defaults to image/jpeg for unknown" do
    assert_equal "image/jpeg", @service.send(:guess_content_type, "https://example.com/image.unknown")
  end

  test "guess_content_type handles URLs without extension" do
    assert_equal "image/jpeg", @service.send(:guess_content_type, "https://example.com/image")
  end

  # Concern inclusion tests
  test "includes BatchProcessor concern" do
    assert @service.respond_to?(:format_duration)
    assert @service.respond_to?(:log_batch_progress)
  end

  test "includes GracefulShutdown concern" do
    assert @service.respond_to?(:should_stop?)
    assert_equal "images", @service.kill_file_name
  end

  # Initialization tests
  test "initializes with stats tracking" do
    service = ArticleImageDownloader.new(verbose: false)
    stats = service.instance_variable_get(:@stats)

    assert_equal 0, stats[:downloaded]
    assert_equal 0, stats[:skipped]
    assert_equal 0, stats[:failed]
    assert_equal 0, stats[:no_image]
  end
end
