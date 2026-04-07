require "test_helper"

class ArticleBiasAnalysisJobTest < ActiveSupport::TestCase
  LONG_CONTENT = ("San Francisco's housing policy has made great progress this year. " * 10).freeze

  setup do
    @source = content_sources(:growsf_police_article)  # Has publication, no existing analysis fixture
    @source.stubs(:raw_content).returns(LONG_CONTENT)
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)
    @publication = @source.publication

    @news_result = {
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
      violation_scores: {
        "source_imbalance" => { "severity" => 1, "evidence" => ["one source type"] },
        "loaded_language" => { "severity" => 0, "evidence" => [] },
        "unlabeled_opinion" => { "severity" => 0, "evidence" => [] }
      },
      figure_sentiments: [
        { "name" => "Chief Scott", "sentiment" => "positive", "intensity" => 2, "evidence" => "favorable quotes" }
      ],
      topic_tags: ["policing", "criminal_justice"],
      implied_beliefs: ["Police leadership is competent"],
      model_used: "haiku+sonnet",
      input_token_count: 2000,
      output_token_count: 500
    }

    @commentary_result = {
      commentary_quality_score: 55,
      commentary_violation_scores: {
        "strawmanning" => { "severity" => 2, "evidence" => ["misrepresented opposition"], "sub_type" => "Strawman" },
        "thesis_absence" => { "severity" => 0, "evidence" => [] }
      },
      figure_sentiments: [
        { "name" => "Jane Doe", "sentiment" => "negative", "intensity" => 3, "evidence" => "hostile framing" }
      ],
      topic_tags: ["housing"],
      implied_beliefs: ["NIMBYs act in bad faith"],
      key_concerns: ["Strawmans opposition"],
      mentioned_figures: [],
      model_used: "haiku+sonnet",
      input_token_count: 1800,
      output_token_count: 400
    }

    # Default: route to news mode
    stub_router("news", "news")
    ArticleBiasAnalyzer.any_instance.stubs(:analyze!).returns(@news_result)
    ArticleCommentaryAnalyzer.any_instance.stubs(:analyze!).returns(@commentary_result)
  end

  # ─────────────────────────────────────────────────────────
  # Scenario 1: News mode — stays news (Cat 10 severity 0-1)
  # ─────────────────────────────────────────────────────────

  test "news mode: runs bias analyzer and saves as news" do
    stub_router("news", "news")

    assert_difference "ArticleAnalysis.count", 1 do
      ArticleBiasAnalysisJob.perform_now(@source.id)
    end

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "completed", analysis.status
    assert_equal "news", analysis.analysis_mode
    assert_equal 30, analysis.bias_score
    assert_equal 75, analysis.quality_score
    assert_nil analysis.commentary_quality_score
    assert_nil analysis.commentary_violation_scores
    assert_nil analysis.last_error
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Scenario 2: News mode — escalates to dual (Cat 10 severity 2+)
  # ─────────────────────────────────────────────────────────

  test "news mode: escalates to dual when Cat 10 unlabeled_opinion severity >= 2" do
    stub_router("news", "news")

    # Cat 10 fires
    escalation_result = @news_result.merge(
      violation_scores: @news_result[:violation_scores].merge(
        "unlabeled_opinion" => { "severity" => 2, "evidence" => ["article reads as opinion"] }
      )
    )
    ArticleBiasAnalyzer.any_instance.stubs(:analyze!).returns(escalation_result)

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "completed", analysis.status
    assert_equal "dual", analysis.analysis_mode
    assert_equal 30, analysis.bias_score                 # News results preserved
    assert_equal 75, analysis.quality_score              # News results preserved
    assert_equal 55, analysis.commentary_quality_score   # Commentary added
    assert analysis.commentary_violation_scores.present?
    # Token counts accumulated
    assert_equal 3800, analysis.input_token_count   # 2000 + 1800
    assert_equal 900, analysis.output_token_count   # 500 + 400
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Scenario 3: News mode — escalation but commentary fails (stays news)
  # ─────────────────────────────────────────────────────────

  test "news mode: stays news when Cat 10 escalation commentary fails" do
    stub_router("news", "news")

    escalation_result = @news_result.merge(
      violation_scores: @news_result[:violation_scores].merge(
        "unlabeled_opinion" => { "severity" => 3, "evidence" => ["pure opinion disguised as news"] }
      )
    )
    ArticleBiasAnalyzer.any_instance.stubs(:analyze!).returns(escalation_result)
    ArticleCommentaryAnalyzer.any_instance.stubs(:analyze!).raises(StandardError.new("LLM timeout"))

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "completed", analysis.status
    assert_equal "news", analysis.analysis_mode          # Stays news
    assert_equal 30, analysis.bias_score                 # News results preserved
    assert_nil analysis.commentary_quality_score         # No commentary
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Scenario 4: Commentary-only mode
  # ─────────────────────────────────────────────────────────

  test "commentary mode: runs commentary analyzer only" do
    stub_router("commentary", "opinion")

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "completed", analysis.status
    assert_equal "commentary", analysis.analysis_mode
    assert_equal "opinion", analysis.article_type
    assert_equal 55, analysis.commentary_quality_score
    assert analysis.commentary_violation_scores.present?
    # No news fields
    assert_nil analysis.bias_score
    assert_nil analysis.quality_score
    assert analysis.violation_scores.blank?
    # Shared fields owned by commentary in commentary mode (Decision 5)
    assert analysis.figure_sentiments.present?
    assert analysis.topic_tags.present?
    assert analysis.implied_beliefs.present?
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Scenario 5: Dual mode (both succeed)
  # ─────────────────────────────────────────────────────────

  test "dual mode: runs both analyzers" do
    stub_router("dual", "news")

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "completed", analysis.status
    assert_equal "dual", analysis.analysis_mode
    # News results
    assert_equal 30, analysis.bias_score
    assert_equal 75, analysis.quality_score
    assert analysis.violation_scores.present?
    # Commentary results
    assert_equal 55, analysis.commentary_quality_score
    assert analysis.commentary_violation_scores.present?
    # Token counts accumulated
    assert_equal 3800, analysis.input_token_count
    assert_equal 900, analysis.output_token_count
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Scenario 6: Dual mode — commentary fails (news preserved)
  # ─────────────────────────────────────────────────────────

  test "dual mode: keeps news results when commentary fails" do
    stub_router("dual", "news")
    ArticleCommentaryAnalyzer.any_instance.stubs(:analyze!).raises(StandardError.new("LLM error"))

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "completed", analysis.status
    assert_equal "news", analysis.analysis_mode          # Stays news
    assert_equal 30, analysis.bias_score                 # News results preserved
    assert_equal 75, analysis.quality_score
    assert_nil analysis.commentary_quality_score         # No commentary
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Outlet mode override
  # ─────────────────────────────────────────────────────────

  test "outlet_mode commentary forces commentary analysis" do
    stub_router("commentary", "news")  # Even if article is classified as news

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "commentary", analysis.analysis_mode
    assert_equal 55, analysis.commentary_quality_score
    assert_nil analysis.bias_score
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Existing behavior: idempotent, status flow, error handling
  # ─────────────────────────────────────────────────────────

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
    end.returns(@news_result)

    ArticleBiasAnalysisJob.perform_now(@source.id)
    assert_includes statuses_seen, "analyzing"
  ensure
    ArticleAnalysis.find_by(content_source: @source)&.destroy
  end

  test "sets status to unworthy for content errors" do
    ArticleBiasAnalyzer.any_instance.stubs(:analyze!).raises(
      ArticleAnalyzerBase::Error.new("Content too short (45 chars, minimum 200)")
    )

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "unworthy", analysis.status
    assert_match(/Content too short/, analysis.last_error)
  ensure
    analysis&.destroy
  end

  test "sets status to failed for non-content errors" do
    ArticleBiasAnalyzer.any_instance.stubs(:analyze!).raises(
      StandardError.new("Anthropic API error: rate limited")
    )

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "failed", analysis.status
    assert_match(/rate limited/, analysis.last_error)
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
    assert_equal "default", ArticleBiasAnalysisJob.new.queue_name
  end

  test "syncs publication_id via model callback" do
    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal @source.publication_id, analysis.publication_id
  ensure
    analysis&.destroy
  end

  test "persists v2 fields (violation_scores, figure_sentiments, topic_tags, implied_beliefs)" do
    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert analysis.violation_scores.present?
    assert_equal 1, analysis.figure_sentiments.length
    assert_equal "Chief Scott", analysis.figure_sentiments.first["name"]
    assert_equal ["policing", "criminal_justice"], analysis.topic_tags
    assert_equal ["Police leadership is competent"], analysis.implied_beliefs

    # SpiderScoring should have derived sub-scores
    assert analysis.bias_sub_scores.present?, "Expected bias_sub_scores to be computed"
    assert analysis.quality_sub_scores.present?, "Expected quality_sub_scores to be computed"
  ensure
    analysis&.destroy
  end

  test "links writer_id on content source" do
    @source.update_column(:author, "Test Job Writer") if @source.author.blank?
    ArticleBiasAnalysisJob.perform_now(@source.id)

    @source.reload
    if @source.author.present?
      assert_not_nil @source.writer_id, "Expected writer_id to be set"
      writer = Writer.find(@source.writer_id)
      assert_equal Writer.canonicalize(@source.author), writer.canonical_name
    end
  ensure
    ArticleAnalysis.find_by(content_source: @source)&.destroy
    Writer.find_by(canonical_name: Writer.canonicalize("Test Job Writer"))&.destroy
  end

  test "creates individual writer records for multi-author sources" do
    @source.update_columns(author: "Job Writer Alpha, Job Writer Beta", writer_id: nil)

    ArticleBiasAnalysisJob.perform_now(@source.id)

    alpha = Writer.find_by(canonical_name: "job writer alpha")
    beta = Writer.find_by(canonical_name: "job writer beta")
    assert_not_nil alpha, "Expected Writer record for 'Job Writer Alpha'"
    assert_not_nil beta, "Expected Writer record for 'Job Writer Beta'"

    @source.reload
    assert_equal alpha.id, @source.writer_id
  ensure
    ArticleAnalysis.find_by(content_source: @source)&.destroy
    Writer.find_by(canonical_name: "job writer alpha")&.destroy
    Writer.find_by(canonical_name: "job writer beta")&.destroy
  end

  test "works with blog_post source type" do
    blog_source = content_sources(:garryslist_housing_post)
    blog_source.update_column(:raw_content, LONG_CONTENT)
    blog_source.stubs(:ai_readable_content).returns(LONG_CONTENT)

    # Blog posts with commentary outlet_mode route to commentary
    stub_router("commentary", "opinion")

    assert_difference "ArticleAnalysis.count", 1 do
      ArticleBiasAnalysisJob.perform_now(blog_source.id)
    end

    analysis = ArticleAnalysis.find_by(content_source: blog_source)
    assert_equal "completed", analysis.status
    assert_equal "commentary", analysis.analysis_mode
    assert_equal 55, analysis.commentary_quality_score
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

  test "article_type comes from classifier via routing" do
    stub_router("news", "analysis")  # Classifier says "analysis"

    ArticleBiasAnalysisJob.perform_now(@source.id)

    analysis = ArticleAnalysis.find_by(content_source: @source)
    assert_equal "analysis", analysis.article_type  # From classifier, not analyzer
  ensure
    analysis&.destroy
  end

  private

  def stub_router(analysis_mode, content_type)
    ContentRoutingService.any_instance.stubs(:route).returns({
      analysis_mode: analysis_mode,
      content_type: content_type,
      classification: { content_type: content_type, confidence: "high", reason: "stubbed" }
    })
  end
end
