require "test_helper"

class ArticleBiasAnalysisJobTest < ActiveSupport::TestCase
  LONG_CONTENT = ("San Francisco's housing policy has made great progress this year. " * 10).freeze

  setup do
    @source = content_sources(:growsf_police_article)  # Has publication, no existing analysis fixture
    @source.stubs(:raw_content).returns(LONG_CONTENT)

    @analyzer_result = {
      article_type: "news",
      bias_score: 30,
      quality_score: 75,
      bias_reasoning: "Pro-public-safety lean with decent sourcing",
      logical_fallacies: [],
      loaded_language: [],
      sourcing_analysis: { "quoted_sources" => [], "missing_perspectives" => [], "one_sided" => false },
      unsubstantiated_claims: [],
      framing_analysis: { "frame_description" => "Public safety narrative", "alternative_frames" => [], "headline_vs_content" => "aligned" },
      key_concerns: [],
      mentioned_figures: [
        { "name" => "Chief Scott", "affiliation" => "SFPD", "role" => "quoted" }
      ],
      mentioned_entities: [
        { "name" => "SFPD", "entity_type" => "government", "role" => "subject" }
      ],
      model_used: "haiku+sonnet",
      input_token_count: 2000,
      output_token_count: 500
    }

    ArticleBiasAnalyzer.any_instance.stubs(:analyze!).returns(@analyzer_result)
  end

  test "creates analysis for new content source" do
    assert_difference "ArticleAnalysis.count", 1 do
      ArticleBiasAnalysisJob.perform_now(@source.id)
    end

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "completed", analysis.status
    assert_equal 30, analysis.bias_score
    assert_equal 75, analysis.quality_score
    assert_equal "news", analysis.article_type
    assert_equal "haiku+sonnet", analysis.model_used
    assert_nil analysis.last_error
  ensure
    analysis&.destroy
  end

  test "updates existing analysis (idempotent)" do
    # Create an initial analysis
    existing = ArticleAnalysis.create!(
      content_source: @source,
      status: "failed",
      last_error: "Previous error"
    )

    assert_no_difference "ArticleAnalysis.count" do
      ArticleBiasAnalysisJob.perform_now(@source.id)
    end

    existing.reload
    assert_equal "completed", existing.status
    assert_equal 30, existing.bias_score
    assert_nil existing.last_error
  ensure
    existing&.destroy
  end

  test "sets status to analyzing before calling analyzer" do
    statuses_seen = []
    ArticleBiasAnalyzer.any_instance.stubs(:analyze!).with do
      analysis = ArticleAnalysis.find_by(content_source: @source)
      statuses_seen << analysis&.status
      true
    end.returns(@analyzer_result)

    ArticleBiasAnalysisJob.perform_now(@source.id)
    assert_includes statuses_seen, "analyzing"
  ensure
    ArticleAnalysis.find_by(content_source: @source)&.destroy
  end

  test "sets status to failed on error" do
    ArticleBiasAnalyzer.any_instance.stubs(:analyze!).raises(
      ArticleBiasAnalyzer::Error.new("Content too short (45 chars, minimum 200)")
    )

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "failed", analysis.status
    assert_match(/Content too short/, analysis.last_error)
  ensure
    analysis&.destroy
  end

  test "does not re-raise on failure" do
    ArticleBiasAnalyzer.any_instance.stubs(:analyze!).raises(StandardError.new("Boom"))

    assert_nothing_raised do
      ArticleBiasAnalysisJob.perform_now(@source.id)
    end
  ensure
    ArticleAnalysis.find_by(content_source: @source)&.destroy
  end

  test "queues on low queue" do
    assert_equal "low", ArticleBiasAnalysisJob.new.queue_name
  end

  test "syncs publication_id via model callback" do
    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal @source.publication_id, analysis.publication_id
  ensure
    analysis&.destroy
  end

  test "creates figure and entity mentions after analysis" do
    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal 1, analysis.figures.count
    assert_equal "Chief Scott", analysis.figures.first.name
    assert_equal 1, analysis.entities.count
    assert_equal "SFPD", analysis.entities.first.name
  ensure
    analysis&.destroy
  end

  test "mentions are not created when analysis fails" do
    ArticleBiasAnalyzer.any_instance.stubs(:analyze!).raises(StandardError.new("Boom"))

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal 0, analysis.figures.count
    assert_equal 0, analysis.entities.count
  ensure
    analysis&.destroy
  end
end
