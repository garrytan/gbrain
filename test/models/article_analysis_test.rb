require "test_helper"

class ArticleAnalysisTest < ActiveSupport::TestCase
  setup do
    @completed = article_analyses(:growsf_housing_analysis)
    @opposition = article_analyses(:opposition_analysis)
    @pending = article_analyses(:pending_analysis)
    @failed = article_analyses(:failed_analysis)
    @unworthy = article_analyses(:unworthy_analysis)
  end

  # ─────────────────────────────────────────────────────────
  # Validations
  # ─────────────────────────────────────────────────────────

  test "validates content_source_id uniqueness" do
    duplicate = ArticleAnalysis.new(
      content_source: @completed.content_source,
      status: "pending"
    )
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:content_source_id], "has already been taken"
  end

  test "validates bias_score in range" do
    @completed.bias_score = 150
    assert_not @completed.valid?
    assert_includes @completed.errors[:bias_score], "is not included in the list"

    @completed.bias_score = -150
    assert_not @completed.valid?

    @completed.bias_score = 50
    assert @completed.valid?
  end

  test "allows nil bias_score" do
    @pending.bias_score = nil
    assert @pending.valid?
  end

  test "validates quality_score in range" do
    @completed.quality_score = 150
    assert_not @completed.valid?

    @completed.quality_score = -1
    assert_not @completed.valid?

    @completed.quality_score = 50
    assert @completed.valid?
  end

  test "allows nil quality_score" do
    @pending.quality_score = nil
    assert @pending.valid?
  end

  test "validates status presence and inclusion" do
    @completed.status = nil
    assert_not @completed.valid?

    @completed.status = "invalid"
    assert_not @completed.valid?

    %w[pending analyzing completed failed unworthy].each do |valid_status|
      @completed.status = valid_status
      assert @completed.valid?, "Expected status '#{valid_status}' to be valid"
    end
  end

  test "validates analysis_mode inclusion" do
    %w[news commentary dual].each do |valid_mode|
      @completed.analysis_mode = valid_mode
      assert @completed.valid?, "Expected analysis_mode '#{valid_mode}' to be valid"
    end

    @completed.analysis_mode = "invalid"
    assert_not @completed.valid?
    assert_includes @completed.errors[:analysis_mode], "is not included in the list"
  end

  test "analysis_mode defaults to news" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.new(content_source: source, status: "pending")
    assert_equal "news", analysis.analysis_mode
  end

  test "validates commentary_quality_score in range" do
    @completed.commentary_quality_score = 150
    assert_not @completed.valid?

    @completed.commentary_quality_score = -1
    assert_not @completed.valid?

    @completed.commentary_quality_score = 75
    assert @completed.valid?
  end

  test "allows nil commentary_quality_score" do
    @completed.commentary_quality_score = nil
    assert @completed.valid?
  end

  # ─────────────────────────────────────────────────────────
  # before_save callback
  # ─────────────────────────────────────────────────────────

  test "syncs publication_id from content_source on save" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.new(
      content_source: source,
      status: "pending"
    )
    # publication_id should be nil before save
    assert_nil analysis.publication_id

    analysis.save!
    assert_equal source.publication_id, analysis.publication_id
  ensure
    analysis&.destroy
  end

  test "syncs publication_id as nil when content_source has no publication" do
    source = content_sources(:garry_tweet)
    analysis = ArticleAnalysis.new(
      content_source: source,
      status: "pending"
    )
    analysis.save!
    assert_nil analysis.publication_id
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Basic Scopes
  # ─────────────────────────────────────────────────────────

  test "completed scope returns only completed analyses" do
    completed = ArticleAnalysis.completed
    assert_includes completed, @completed
    assert_includes completed, @opposition
    assert_not_includes completed, @pending
    assert_not_includes completed, @failed
    assert_not_includes completed, @unworthy
  end

  test "unworthy scope returns only unworthy analyses" do
    unworthy = ArticleAnalysis.unworthy
    assert_includes unworthy, @unworthy
    assert_not_includes unworthy, @completed
    assert_not_includes unworthy, @failed
  end

  test "by_publication scope filters by publication_id" do
    growsf = publications(:growsf_pub)
    results = ArticleAnalysis.by_publication(growsf.id)
    assert results.all? { |a| a.publication_id == growsf.id }
    assert results.include?(@completed)
  end

  test "by_author scope filters by content_source author" do
    results = ArticleAnalysis.by_author("GrowSF")
    assert results.any?
    results.each do |a|
      author = a.content_source.author
      assert Writer.split_author_string(author).any? { |n| Writer.canonicalize(n) == Writer.canonicalize("GrowSF") },
        "Expected author string '#{author}' to contain 'GrowSF'"
    end
  end

  test "by_author scope finds blog_post source types" do
    source = content_sources(:garryslist_housing_post)
    assert_equal "blog_post", source.source_type
    analysis = ArticleAnalysis.create!(
      content_source: source,
      status: "completed",
      bias_score: 10,
      quality_score: 80
    )

    results = ArticleAnalysis.by_author(source.author)
    assert results.any?, "Expected by_author to find blog_post sources"
    assert results.map(&:content_source_id).include?(source.id)
  ensure
    analysis&.destroy
  end

  test "by_author scope finds co-authored articles" do
    source = content_sources(:growsf_article)
    original_author = source.author
    source.update_column(:author, "Alpha CoAuthor, Beta CoAuthor")

    # Find by second (co-)author
    results = ArticleAnalysis.completed.by_author("Beta CoAuthor")
    assert results.any?, "Expected by_author to find co-authored article for 'Beta CoAuthor'"
    assert results.map(&:content_source_id).include?(source.id)

    # Find by first author too
    results = ArticleAnalysis.completed.by_author("Alpha CoAuthor")
    assert results.any?, "Expected by_author to find co-authored article for 'Alpha CoAuthor'"
  ensure
    source.update_column(:author, original_author)
  end

  test "recent scope orders by created_at desc" do
    results = ArticleAnalysis.recent
    # Verify the scope applies a created_at desc order
    assert_includes results.to_sql, "ORDER BY"
    assert_includes results.to_sql.downcase, "created_at"
    assert_equal ArticleAnalysis.count, results.count
  end

  # ─────────────────────────────────────────────────────────
  # Aggregation Scopes
  # ─────────────────────────────────────────────────────────

  test "publication_stats returns publications with aggregated data" do
    stats = ArticleAnalysis.publication_stats.to_a
    assert stats.any?, "Expected at least one publication with analyses"

    growsf_stat = stats.find { |s| s.id == publications(:growsf_pub).id }
    assert_not_nil growsf_stat
    assert_equal 2, growsf_stat.analysis_count.to_i
    assert growsf_stat.respond_to?(:avg_bias)
    assert growsf_stat.respond_to?(:left_count)
    assert growsf_stat.respond_to?(:center_count)
    assert growsf_stat.respond_to?(:right_count)
  end

  test "publication_stats excludes non-completed analyses" do
    stats = ArticleAnalysis.publication_stats.to_a
    # pending and failed analyses should not be counted
    ids = stats.map(&:id)
    # Only publications with completed analyses should appear
    stats.each do |stat|
      assert stat.analysis_count.to_i > 0
    end
  end

  test "bias_distribution returns direction => count hash" do
    dist = ArticleAnalysis.bias_distribution
    assert dist.is_a?(Hash)
    # Our fixtures have scores: 35, 20, -5, -65
    # 35 => center_right, 20 => center, -5 => center, -65 => left
    assert dist.values.all? { |v| v.is_a?(Integer) }
  end

  test "writer_stats returns authors with article counts for a publication" do
    growsf = publications(:growsf_pub)
    stats = ArticleAnalysis.writer_stats(growsf.id).to_a
    assert stats.any?
    stats.each do |ws|
      assert ws.respond_to?(:author)
      assert ws.respond_to?(:article_count)
      assert ws.respond_to?(:avg_bias)
      assert ws.author.present?
    end
  end

  # ─────────────────────────────────────────────────────────
  # Helper Methods
  # ─────────────────────────────────────────────────────────

  test "fallacy_count returns correct count" do
    assert_equal 0, @completed.fallacy_count
    assert_equal 2, @opposition.fallacy_count
  end

  test "loaded_language_count returns correct count" do
    assert_equal 1, @completed.loaded_language_count
    assert_equal 1, @opposition.loaded_language_count
  end

  test "claim_count returns correct count" do
    assert_equal 0, @completed.claim_count
    assert_equal 1, @opposition.claim_count
  end

  test "one_sided? returns true when sourcing is one-sided" do
    assert_not @completed.one_sided?
    assert @opposition.one_sided?
  end

  test "one_sided? handles nil sourcing_analysis" do
    analysis = ArticleAnalysis.new(sourcing_analysis: nil)
    assert_not analysis.one_sided?
  end

  # ─────────────────────────────────────────────────────────
  # Class Methods
  # ─────────────────────────────────────────────────────────

  test "bias_direction_for returns correct direction" do
    assert_equal "far_left", ArticleAnalysis.bias_direction_for(-100)
    assert_equal "far_left", ArticleAnalysis.bias_direction_for(-75)
    assert_equal "left", ArticleAnalysis.bias_direction_for(-74)
    assert_equal "left", ArticleAnalysis.bias_direction_for(-40)
    assert_equal "center_left", ArticleAnalysis.bias_direction_for(-39)
    assert_equal "center_left", ArticleAnalysis.bias_direction_for(-10)
    assert_equal "center", ArticleAnalysis.bias_direction_for(-9)
    assert_equal "center", ArticleAnalysis.bias_direction_for(0)
    assert_equal "center", ArticleAnalysis.bias_direction_for(10)
    assert_equal "center_right", ArticleAnalysis.bias_direction_for(11)
    assert_equal "center_right", ArticleAnalysis.bias_direction_for(40)
    assert_equal "right", ArticleAnalysis.bias_direction_for(41)
    assert_equal "right", ArticleAnalysis.bias_direction_for(75)
    assert_equal "far_right", ArticleAnalysis.bias_direction_for(76)
    assert_equal "far_right", ArticleAnalysis.bias_direction_for(100)
  end

  test "bias_direction_for handles string input" do
    assert_equal "center", ArticleAnalysis.bias_direction_for("0")
    assert_equal "left", ArticleAnalysis.bias_direction_for("-50")
  end

  test "quality_label returns correct tier" do
    assert_equal "excellent", ArticleAnalysis.quality_label(90)
    assert_equal "good", ArticleAnalysis.quality_label(70)
    assert_equal "fair", ArticleAnalysis.quality_label(50)
    assert_equal "poor", ArticleAnalysis.quality_label(30)
    assert_equal "very_poor", ArticleAnalysis.quality_label(10)
  end

  test "commentary_quality_label returns tier based on commentary_quality_score" do
    @completed.commentary_quality_score = 85
    assert_equal "excellent", @completed.commentary_quality_label

    @completed.commentary_quality_score = 45
    assert_equal "fair", @completed.commentary_quality_label

    @completed.commentary_quality_score = nil
    assert_nil @completed.commentary_quality_label
  end

  test "dual_scan_synthesis returns nil for non-dual mode" do
    @completed.analysis_mode = "news"
    assert_nil @completed.dual_scan_synthesis

    @completed.analysis_mode = "commentary"
    assert_nil @completed.dual_scan_synthesis
  end

  test "dual_scan_synthesis identifies mislabeled advocacy" do
    @completed.analysis_mode = "dual"
    @completed.quality_score = 30
    @completed.commentary_quality_score = 70
    assert_match(/Weak journalism, decent opinion/, @completed.dual_scan_synthesis)
  end

  test "dual_scan_synthesis identifies poor quality in both modes" do
    @completed.analysis_mode = "dual"
    @completed.quality_score = 20
    @completed.commentary_quality_score = 25
    assert_match(/Poor quality/, @completed.dual_scan_synthesis)
  end

  test "dual_scan_synthesis identifies competent dual content" do
    @completed.analysis_mode = "dual"
    @completed.quality_score = 70
    @completed.commentary_quality_score = 65
    assert_match(/Competent as both/, @completed.dual_scan_synthesis)
  end

  test "dual_scan_synthesis identifies solid journalism" do
    @completed.analysis_mode = "dual"
    @completed.quality_score = 80
    @completed.commentary_quality_score = 35
    assert_match(/Solid journalism/, @completed.dual_scan_synthesis)
  end

  test "dual_scan_synthesis handles mixed signals" do
    @completed.analysis_mode = "dual"
    @completed.quality_score = 45
    @completed.commentary_quality_score = 50
    assert_match(/Mixed signals/, @completed.dual_scan_synthesis)
  end

  # ─────────────────────────────────────────────────────────
  # SpiderScoring: violation_scores → sub-scores derivation
  # ─────────────────────────────────────────────────────────

  test "compute_spider_scores derives bias and quality sub-scores from violation_scores" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.create!(
      content_source: source,
      status: "completed",
      violation_scores: {
        "source_imbalance" => { "severity" => 2, "evidence" => ["only one side quoted"] },
        "loaded_language" => { "severity" => 1, "evidence" => ["emotional phrase"] },
        "missing_context" => { "severity" => 0, "evidence" => [] },
        "protagonist_villain" => { "severity" => 3, "evidence" => ["clear villain framing"] },
        "buried_counter" => { "severity" => 1, "evidence" => ["rebuttal in last paragraph"] }
      }
    )

    # Bias sub-scores: severity * 33.3
    assert_equal 67, analysis.bias_sub_scores["source_selection"]     # source_imbalance sev 2
    assert_equal 33, analysis.bias_sub_scores["language_loading"]     # loaded_language sev 1
    assert_equal 100, analysis.bias_sub_scores["framing_consistency"] # MAX(protagonist_villain=3, buried_counter=1) = 3
    assert_equal 0, analysis.bias_sub_scores["omission_pattern"]      # MAX(missing_context=0, missing_scope=nil) = 0
    assert_equal 100, analysis.bias_sub_scores["narrative_casting"]   # protagonist_villain sev 3
    assert_equal 0, analysis.bias_sub_scores["target_fixation"]       # always 0 (non-violation derived)
    assert_equal 0, analysis.bias_sub_scores["topic_obsession"]       # always 0 (non-violation derived)

    # Quality sub-scores: 100 - (severity * 33.3)
    assert_equal 33, analysis.quality_sub_scores["source_diversity"]    # MAX(source_imbalance=2) = 2
    assert_equal 100, analysis.quality_sub_scores["headline_integrity"] # no headline_mismatch
    assert_equal 100, analysis.quality_sub_scores["context_completeness"] # MAX(missing_context=0) = 0
    assert_equal 67, analysis.quality_sub_scores["structural_balance"]   # buried_counter sev 1
  ensure
    analysis&.destroy
  end

  test "compute_spider_scores handles all-zero violations" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.create!(
      content_source: source,
      status: "completed",
      violation_scores: SpiderScoring::VIOLATION_KEYS.index_with { |_| { "severity" => 0, "evidence" => [] } }
    )

    # All bias sub-scores should be 0
    analysis.bias_sub_scores.each do |axis, score|
      assert_equal 0, score, "Expected bias axis '#{axis}' to be 0"
    end
    # All quality sub-scores should be 100
    analysis.quality_sub_scores.each do |axis, score|
      assert_equal 100, score, "Expected quality axis '#{axis}' to be 100"
    end
  ensure
    analysis&.destroy
  end

  test "compute_spider_scores handles all-max violations" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.create!(
      content_source: source,
      status: "completed",
      violation_scores: SpiderScoring::VIOLATION_KEYS.index_with { |_| { "severity" => 3, "evidence" => ["evidence"] } }
    )

    # All mapped bias sub-scores should be 100 (except non-violation axes)
    SpiderScoring::BIAS_MAPPING.each do |axis, _|
      assert_equal 100, analysis.bias_sub_scores[axis], "Expected bias axis '#{axis}' to be 100"
    end
    # All quality sub-scores should be 0
    analysis.quality_sub_scores.each do |axis, score|
      assert_equal 0, score, "Expected quality axis '#{axis}' to be 0"
    end
  ensure
    analysis&.destroy
  end

  test "compute_spider_scores skips when violation_scores blank" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.new(
      content_source: source,
      status: "completed",
      violation_scores: {}
    )
    analysis.save!

    assert_equal({}, analysis.bias_sub_scores)
    assert_equal({}, analysis.quality_sub_scores)
  ensure
    analysis&.destroy
  end

  test "compute_spider_scores uses MAX severity for multi-violation axes" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.create!(
      content_source: source,
      status: "completed",
      violation_scores: {
        "editorializing" => { "severity" => 1, "evidence" => [] },
        "unlabeled_opinion" => { "severity" => 3, "evidence" => [] }
      }
    )

    # opinion_separation maps to MAX(editorializing=1, unlabeled_opinion=3) = 3
    assert_equal 0, analysis.quality_sub_scores["opinion_separation"]  # 100 - 3*33.3 = 0

    # advocacy_crossing maps to MAX(unlabeled_opinion=3, advocacy_framing=nil) = 3
    assert_equal 100, analysis.bias_sub_scores["advocacy_crossing"]
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Commentary SpiderScoring
  # ─────────────────────────────────────────────────────────

  test "compute_spider_scores derives commentary_quality_sub_scores from commentary_violation_scores" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.create!(
      content_source: source,
      status: "completed",
      analysis_mode: "commentary",
      commentary_violation_scores: {
        "strawmanning" => { "severity" => 2, "evidence" => ["misrepresented opposition"] },
        "no_counterevidence" => { "severity" => 1, "evidence" => ["no rebuttal addressed"] },
        "logical_fallacy" => { "severity" => 3, "evidence" => ["slippery slope argument"] },
        "unsupported_claims" => { "severity" => 0, "evidence" => [] },
        "undisclosed_conflict" => { "severity" => 2, "evidence" => ["author is on the board"] }
      }
    )

    # opponent_engagement maps to MAX(strawmanning=2, no_counterevidence=1) = 2
    assert_equal 33, analysis.commentary_quality_sub_scores["opponent_engagement"] # 100 - 2*33.3

    # logical_validity maps to MAX(logical_fallacy=3, ...) = 3
    assert_equal 0, analysis.commentary_quality_sub_scores["logical_validity"] # 100 - 3*33.3

    # evidentiary_rigor maps to MAX(unsupported_claims=0, cherry_picked_data=nil, ...) = 0
    assert_equal 100, analysis.commentary_quality_sub_scores["evidentiary_rigor"]

    # transparency maps to MAX(undisclosed_conflict=2, ...) = 2
    assert_equal 33, analysis.commentary_quality_sub_scores["transparency"]
  ensure
    analysis&.destroy
  end

  test "compute_spider_scores triggers on commentary_violation_scores change" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.create!(
      content_source: source,
      status: "completed",
      analysis_mode: "commentary"
    )
    assert_nil analysis.commentary_quality_sub_scores

    # Now update commentary_violation_scores — should trigger compute
    analysis.update!(
      commentary_violation_scores: {
        "thesis_absence" => { "severity" => 1, "evidence" => ["no clear thesis"] }
      }
    )
    assert_not_nil analysis.commentary_quality_sub_scores
    # thesis_coherence maps to MAX(thesis_absence=1, ...) = 1
    assert_equal 67, analysis.commentary_quality_sub_scores["thesis_coherence"]
  ensure
    analysis&.destroy
  end

  test "compute_spider_scores handles both news and commentary violations in dual mode" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.create!(
      content_source: source,
      status: "completed",
      analysis_mode: "dual",
      violation_scores: {
        "source_imbalance" => { "severity" => 2, "evidence" => ["one side only"] }
      },
      commentary_violation_scores: {
        "strawmanning" => { "severity" => 3, "evidence" => ["misrepresented argument"] }
      }
    )

    # News spider scores populated
    assert_equal 67, analysis.bias_sub_scores["source_selection"]
    assert_equal 33, analysis.quality_sub_scores["source_diversity"]

    # Commentary spider scores populated
    assert_equal 0, analysis.commentary_quality_sub_scores["opponent_engagement"] # strawmanning=3
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Weighted Violation Totals
  # ─────────────────────────────────────────────────────────

  test "weighted_violation_total applies news severity weights" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.create!(
      content_source: source,
      status: "completed",
      violation_scores: {
        "unlabeled_opinion" => { "severity" => 2, "evidence" => [] },     # ×1.5 = 3.0
        "editorializing" => { "severity" => 1, "evidence" => [] },        # ×1.25 = 1.25
        "loaded_language" => { "severity" => 1, "evidence" => [] }        # ×1.0 = 1.0
      }
    )

    assert_in_delta 5.25, analysis.weighted_violation_total, 0.01
  ensure
    analysis&.destroy
  end

  test "commentary_weighted_violation_total applies commentary severity weights" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.create!(
      content_source: source,
      status: "completed",
      analysis_mode: "commentary",
      commentary_violation_scores: {
        "strawmanning" => { "severity" => 2, "evidence" => [] },          # ×1.5 = 3.0
        "unsupported_claims" => { "severity" => 1, "evidence" => [] },    # ×1.25 = 1.25
        "emotional_manipulation" => { "severity" => 1, "evidence" => [] } # ×1.0 = 1.0
      }
    )

    assert_in_delta 5.25, analysis.commentary_weighted_violation_total, 0.01
  ensure
    analysis&.destroy
  end

  test "weighted_violation_total returns 0 for blank scores" do
    assert_equal 0.0, ArticleAnalysis.new.weighted_violation_total
    assert_equal 0.0, ArticleAnalysis.new.commentary_weighted_violation_total
  end

  # ─────────────────────────────────────────────────────────
  # Associations
  # ─────────────────────────────────────────────────────────

  test "content_source association works" do
    assert_equal content_sources(:growsf_article), @completed.content_source
  end

  test "publication association works" do
    assert_equal publications(:growsf_pub), @completed.publication
  end

  test "content_source has_one article_analysis" do
    source = content_sources(:growsf_article)
    assert_equal @completed, source.article_analysis
  end

  test "publication has_many article_analyses" do
    pub = publications(:growsf_pub)
    assert pub.article_analyses.include?(@completed)
  end
end
