require "test_helper"

class WriterProfileServiceTest < ActiveSupport::TestCase
  setup do
    @pub = publications(:growsf_pub)
    @writer = Writer.find_or_create_by_name("Profile Test Writer", publication: @pub)

    # Create 5 analyses with known patterns for this writer
    @sources = 5.times.map do |i|
      ContentSource.create!(
        source_url: "https://example.com/profile-test-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        publication: @pub,
        writer: @writer,
        author: "Profile Test Writer",
        title: "Test Article #{i}"
      )
    end

    # Article 0-2: policing articles with anti-SFPOA sentiment
    @analyses = []
    3.times do |i|
      @analyses << ArticleAnalysis.create!(
        content_source: @sources[i],
        status: "completed",
        bias_score: -40 - i * 5,
        quality_score: 65 + i * 5,
        violation_scores: {
          "source_imbalance" => { "severity" => 2, "evidence" => ["one-sided sourcing"] },
          "loaded_language" => { "severity" => 1, "evidence" => ["charged phrase"] },
          "protagonist_villain" => { "severity" => i, "evidence" => i > 0 ? ["villain framing"] : [] }
        },
        figure_sentiments: [
          { "name" => "SFPOA", "sentiment" => "negative", "intensity" => 4, "evidence" => "anti-union framing" },
          { "name" => "Dean Preston", "sentiment" => "positive", "intensity" => 3, "evidence" => "sympathetic portrayal" }
        ],
        topic_tags: ["policing", "criminal_justice"],
        implied_beliefs: ["Police unions obstruct reform", "Civilian oversight is essential"],
        sourcing_analysis: {
          "quoted_sources" => [
            { "name" => "ACLU spokesperson" },
            { "name" => "Community leader" }
          ],
          "missing_perspectives" => ["Police officers", "Union representatives"]
        }
      )
    end

    # Article 3: housing article (different topic, no SFPOA)
    @analyses << ArticleAnalysis.create!(
      content_source: @sources[3],
      status: "completed",
      bias_score: -30,
      quality_score: 70,
      violation_scores: {
        "missing_context" => { "severity" => 1, "evidence" => ["missing context"] }
      },
      figure_sentiments: [
        { "name" => "Dean Preston", "sentiment" => "positive", "intensity" => 2, "evidence" => "positive coverage" }
      ],
      topic_tags: ["housing"],
      implied_beliefs: ["Housing development displaces communities"],
      sourcing_analysis: {
        "quoted_sources" => [{ "name" => "ACLU spokesperson" }],
        "missing_perspectives" => ["Developers"]
      }
    )

    # Article 4: education article
    @analyses << ArticleAnalysis.create!(
      content_source: @sources[4],
      status: "completed",
      bias_score: -25,
      quality_score: 80,
      violation_scores: {
        "editorializing" => { "severity" => 1, "evidence" => ["editorial tone"] }
      },
      figure_sentiments: [
        { "name" => "SFPOA", "sentiment" => "negative", "intensity" => 3, "evidence" => "critical mention" }
      ],
      topic_tags: ["education", "policing"],
      implied_beliefs: ["Police unions obstruct reform"],
      sourcing_analysis: {
        "quoted_sources" => [{ "name" => "School board member" }],
        "missing_perspectives" => ["Police officers"]
      }
    )
  end

  teardown do
    @analyses.each(&:destroy)
    @sources.each(&:destroy)
    @writer&.destroy
  end

  test "compute returns full profile hash" do
    profile = WriterProfileService.new(@writer).compute
    assert_equal 5, profile[:article_count]
    assert profile[:avg_bias].is_a?(Numeric)
    assert profile[:avg_quality].is_a?(Numeric)
    assert profile[:spider_bias].is_a?(Hash)
    assert profile[:spider_quality].is_a?(Hash)
    assert profile[:hobby_horses].is_a?(Array)
    assert profile[:targets].is_a?(Array)
    assert profile[:sacred_cows].is_a?(Array)
    assert profile[:core_beliefs].is_a?(Array)
    assert profile[:violation_fingerprint].is_a?(Array)
    assert profile[:go_to_sources].is_a?(Array)
    assert profile[:missing_source_bench].is_a?(Array)
  end

  test "compute returns empty profile when fewer than MIN_ARTICLES" do
    # Destroy 3 analyses to leave only 2
    @analyses.pop(3).each(&:destroy)
    profile = WriterProfileService.new(@writer).compute
    assert_equal 0, profile[:article_count]
    assert_equal [], profile[:hobby_horses]
  end

  test "hobby_horses shows policing as top topic" do
    profile = WriterProfileService.new(@writer).compute
    top = profile[:hobby_horses].first
    assert_equal "policing", top["topic"]
    assert_equal 4, top["count"]  # articles 0,1,2,4
    assert_equal 80, top["pct"]   # 4/5 = 80%
  end

  test "targets identifies SFPOA as consistent target" do
    profile = WriterProfileService.new(@writer).compute
    sfpoa = profile[:targets].find { |t| t["name"] == "SFPOA" }
    assert_not_nil sfpoa, "Expected SFPOA in targets"
    assert sfpoa["negative_pct"] >= 60, "Expected SFPOA negative_pct >= 60"
    assert_equal 4, sfpoa["total_mentions"]  # articles 0,1,2,4
  end

  test "sacred_cows identifies Dean Preston" do
    profile = WriterProfileService.new(@writer).compute
    preston = profile[:sacred_cows].find { |sc| sc["name"] == "Dean Preston" }
    assert_not_nil preston, "Expected Dean Preston in sacred_cows"
    assert preston["positive_pct"] >= 60, "Expected Dean Preston positive_pct >= 60"
  end

  test "violation_fingerprint includes source_imbalance with correct count" do
    profile = WriterProfileService.new(@writer).compute
    si = profile[:violation_fingerprint].find { |v| v["violation"] == "source_imbalance" }
    assert_not_nil si, "Expected source_imbalance in violation_fingerprint"
    assert_equal 3, si["count"]  # articles 0,1,2
    assert_equal 60, si["pct"]   # 3/5 = 60%
  end

  test "go_to_sources shows ACLU spokesperson" do
    profile = WriterProfileService.new(@writer).compute
    aclu = profile[:go_to_sources].find { |s| s["name"] == "ACLU spokesperson" }
    assert_not_nil aclu, "Expected ACLU spokesperson in go_to_sources"
    assert_equal 4, aclu["count"]  # articles 0,1,2,3
  end

  test "missing_source_bench shows Police officers" do
    profile = WriterProfileService.new(@writer).compute
    police = profile[:missing_source_bench].find { |m| m["perspective"] == "Police officers" }
    assert_not_nil police, "Expected 'Police officers' in missing_source_bench"
    assert police["count"] >= 3
  end

  test "spider_bias averages sub-scores across articles" do
    profile = WriterProfileService.new(@writer).compute
    # source_selection mapped from source_imbalance (sev 2 in articles 0,1,2 → 67 each, 0 in 3,4)
    # avg = (67 + 67 + 67 + 0 + 0) / 5 = 40.2
    assert_in_delta 40.2, profile[:spider_bias]["source_selection"], 1.0
  end

  test "spider_quality averages sub-scores across articles" do
    profile = WriterProfileService.new(@writer).compute
    # source_diversity mapped from source_imbalance (sev 2 in articles 0,1,2 → quality 33 each, 100 in 3,4)
    # avg = (33 + 33 + 33 + 100 + 100) / 5 = 59.8
    assert_in_delta 59.8, profile[:spider_quality]["source_diversity"], 1.0
  end

  test "compute scoped to publication" do
    # Create an analysis for another publication
    other_pub = publications(:sf_standard)
    other_source = ContentSource.create!(
      source_url: "https://other-pub.com/article-#{SecureRandom.hex(4)}",
      source_type: :article,
      publication: other_pub,
      writer: @writer,
      author: "Profile Test Writer"
    )
    other_analysis = ArticleAnalysis.create!(
      content_source: other_source,
      status: "completed",
      bias_score: 50,
      quality_score: 90,
      violation_scores: {},
      figure_sentiments: [],
      topic_tags: ["tech_industry"],
      implied_beliefs: []
    )

    # Scoped to @pub should exclude the other_pub analysis
    profile = WriterProfileService.new(@writer, publication: @pub).compute
    assert_equal 5, profile[:article_count]  # only @pub articles

    # Unscoped should include all 6
    full_profile = WriterProfileService.new(@writer).compute
    assert_equal 6, full_profile[:article_count]
  ensure
    other_analysis&.destroy
    other_source&.destroy
  end

  test "core_beliefs clusters beliefs via Haiku (stubbed)" do
    profile = WriterProfileService.new(@writer).compute
    # "Police unions obstruct reform" appears in 4/5 articles (>30% threshold)
    belief = profile[:core_beliefs].find { |b| b["label"].include?("Police") || b["count"] >= 3 }
    assert_not_nil belief, "Expected a core belief about policing"
    assert belief["count"] >= 3
  end
end
