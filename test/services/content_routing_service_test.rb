require "test_helper"

class ContentRoutingServiceTest < ActiveSupport::TestCase
  LONG_CONTENT = ("San Francisco's housing policy has made great progress this year. " * 10).freeze

  setup do
    @source = content_sources(:growsf_article)
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)
    @publication = @source.publication
  end

  # ─────────────────────────────────────────────────────────
  # outlet_mode = commentary
  # ─────────────────────────────────────────────────────────

  test "commentary outlet_mode routes to commentary regardless of article type" do
    @publication.update!(outlet_mode: "commentary")
    stub_classifier("news")

    result = ContentRoutingService.new(@source).route
    assert_equal "commentary", result[:analysis_mode]
    assert_equal "news", result[:content_type]
  end

  test "commentary outlet_mode with opinion article still routes to commentary" do
    @publication.update!(outlet_mode: "commentary")
    stub_classifier("opinion")

    result = ContentRoutingService.new(@source).route
    assert_equal "commentary", result[:analysis_mode]
  end

  # ─────────────────────────────────────────────────────────
  # outlet_mode = dual
  # ─────────────────────────────────────────────────────────

  test "dual outlet_mode routes to dual regardless of article type" do
    @publication.update!(outlet_mode: "dual")
    stub_classifier("news")

    result = ContentRoutingService.new(@source).route
    assert_equal "dual", result[:analysis_mode]
  end

  test "dual outlet_mode with opinion article still routes to dual" do
    @publication.update!(outlet_mode: "dual")
    stub_classifier("opinion")

    result = ContentRoutingService.new(@source).route
    assert_equal "dual", result[:analysis_mode]
  end

  # ─────────────────────────────────────────────────────────
  # outlet_mode = news (default — classification determines route)
  # ─────────────────────────────────────────────────────────

  test "news outlet_mode with news article routes to news" do
    @publication.update!(outlet_mode: "news")
    stub_classifier("news")

    result = ContentRoutingService.new(@source).route
    assert_equal "news", result[:analysis_mode]
    assert_equal "news", result[:content_type]
  end

  test "news outlet_mode with analysis article routes to news" do
    @publication.update!(outlet_mode: "news")
    stub_classifier("analysis")

    result = ContentRoutingService.new(@source).route
    assert_equal "news", result[:analysis_mode]
    assert_equal "analysis", result[:content_type]
  end

  test "news outlet_mode with opinion article routes to commentary" do
    @publication.update!(outlet_mode: "news")
    stub_classifier("opinion")

    result = ContentRoutingService.new(@source).route
    assert_equal "commentary", result[:analysis_mode]
    assert_equal "opinion", result[:content_type]
  end

  test "news outlet_mode with editorial article routes to commentary" do
    @publication.update!(outlet_mode: "news")
    stub_classifier("editorial")

    result = ContentRoutingService.new(@source).route
    assert_equal "commentary", result[:analysis_mode]
    assert_equal "editorial", result[:content_type]
  end

  test "news outlet_mode with advocacy article routes to commentary" do
    @publication.update!(outlet_mode: "news")
    stub_classifier("advocacy")

    result = ContentRoutingService.new(@source).route
    assert_equal "commentary", result[:analysis_mode]
    assert_equal "advocacy", result[:content_type]
  end

  # ─────────────────────────────────────────────────────────
  # Edge cases
  # ─────────────────────────────────────────────────────────

  test "nil publication defaults to news classification" do
    @source.stubs(:publication).returns(nil)
    stub_classifier("news")

    result = ContentRoutingService.new(@source).route
    assert_equal "news", result[:analysis_mode]
  end

  test "nil publication with opinion content routes to commentary" do
    @source.stubs(:publication).returns(nil)
    stub_classifier("opinion")

    result = ContentRoutingService.new(@source).route
    assert_equal "commentary", result[:analysis_mode]
  end

  test "classification result is included in routing result" do
    @publication.update!(outlet_mode: "news")
    stub_classifier("opinion")

    result = ContentRoutingService.new(@source).route
    assert_not_nil result[:classification]
    assert_equal "opinion", result[:classification][:content_type]
    assert_equal "high", result[:classification][:confidence]
  end

  private

  def stub_classifier(content_type)
    ArticleContentClassifier.any_instance.stubs(:classify).returns({
      content_type: content_type,
      confidence: "high",
      reason: "stubbed",
      reasoning: "Stubbed for test"
    })
  end
end
