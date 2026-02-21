require "test_helper"

class MentionExtractorTest < ActiveSupport::TestCase
  setup do
    @analysis = article_analyses(:growsf_housing_analysis)
  end

  # ─────────────────────────────────────────────────────────
  # Figure extraction
  # ─────────────────────────────────────────────────────────

  test "creates figures from mentioned_figures data" do
    # Clear existing fixture mentions for a clean test
    @analysis.article_figure_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [
        { name: "Tom Steyer", affiliation: "Billionaire", role: "quoted" },
        { name: "Joe Lonsdale", affiliation: "Venture capitalist", role: "mentioned" }
      ]
    )

    assert_equal 2, result[:figures_count]
    assert_equal 2, @analysis.reload.figures.count

    tom = Figure.find_by(canonical_name: "tom steyer")
    assert tom.present?
    assert_equal "Billionaire", tom.affiliation
    assert_equal "tom-steyer", tom.slug

    joe = Figure.find_by(canonical_name: "joe lonsdale")
    assert joe.present?
    assert_equal "Venture capitalist", joe.affiliation
  end

  test "reuses existing figures by canonical name" do
    existing = figures(:garry_tan)
    @analysis.article_figure_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [
        { name: "  Garry  Tan  ", role: "quoted" }
      ]
    )

    assert_equal 1, result[:figures_count]
    assert_includes @analysis.reload.figures, existing
    # Should not create a duplicate
    assert_equal 1, Figure.where(canonical_name: "garry tan").count
  end

  test "skips blank names" do
    @analysis.article_figure_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [
        { name: "", role: "mentioned" },
        { name: nil, role: "mentioned" },
        { name: "Valid Person", role: "mentioned" }
      ]
    )

    assert_equal 1, result[:figures_count]
  end

  # ─────────────────────────────────────────────────────────
  # Entity extraction
  # ─────────────────────────────────────────────────────────

  test "creates entities from mentioned_entities data" do
    @analysis.article_entity_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_entities: [
        { name: "OpenAI", entity_type: "company", role: "mentioned" },
        { name: "SF Board of Supervisors", entity_type: "government", role: "source" }
      ]
    )

    assert_equal 2, result[:entities_count]
    assert_equal 2, @analysis.reload.entities.count

    openai = Entity.find_by(canonical_name: "openai")
    assert openai.present?
    assert_equal "company", openai.entity_type
  end

  test "reuses existing entities by canonical name" do
    existing = entities(:y_combinator)
    @analysis.article_entity_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_entities: [
        { name: "Y Combinator", entity_type: "company", role: "mentioned" }
      ]
    )

    assert_equal 1, result[:entities_count]
    assert_includes @analysis.reload.entities, existing
  end

  # ─────────────────────────────────────────────────────────
  # Idempotent re-extraction
  # ─────────────────────────────────────────────────────────

  test "clears existing mentions before re-extraction" do
    # Analysis starts with fixture mentions
    initial_count = @analysis.article_figure_mentions.count
    assert initial_count > 0

    MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [{ name: "New Person", role: "mentioned" }]
    )

    assert_equal 1, @analysis.reload.article_figure_mentions.count
  end

  # ─────────────────────────────────────────────────────────
  # String key handling (from JSONB / LLM responses)
  # ─────────────────────────────────────────────────────────

  test "handles string keys from JSONB data" do
    @analysis.article_figure_mentions.destroy_all
    @analysis.article_entity_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [
        { "name" => "String Key Person", "affiliation" => "Org", "role" => "quoted" }
      ],
      mentioned_entities: [
        { "name" => "String Key Corp", "entity_type" => "company", "role" => "mentioned" }
      ]
    )

    assert_equal 1, result[:figures_count]
    assert_equal 1, result[:entities_count]
  end

  # ─────────────────────────────────────────────────────────
  # Empty inputs
  # ─────────────────────────────────────────────────────────

  test "handles empty arrays gracefully" do
    @analysis.article_figure_mentions.destroy_all
    @analysis.article_entity_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [],
      mentioned_entities: []
    )

    assert_equal 0, result[:figures_count]
    assert_equal 0, result[:entities_count]
  end

  # ─────────────────────────────────────────────────────────
  # Role assignment
  # ─────────────────────────────────────────────────────────

  test "stores role on mention join record" do
    MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [{ name: "Quoted Person", role: "quoted" }]
    )

    mention = @analysis.reload.article_figure_mentions.first
    assert_equal "quoted", mention.role
  end

  test "defaults role to mentioned when not specified" do
    MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [{ name: "No Role Person" }]
    )

    mention = @analysis.reload.article_figure_mentions.first
    assert_equal "mentioned", mention.role
  end

  # ─────────────────────────────────────────────────────────
  # Sentiment propagation from figure_sentiments JSONB
  # ─────────────────────────────────────────────────────────

  test "propagates sentiment data from figure_sentiments JSONB" do
    @analysis.article_figure_mentions.destroy_all

    # The growsf_housing_analysis fixture has figure_sentiments:
    # [{"name"=>"Mayor Breed", "sentiment"=>"positive", "intensity"=>3, "evidence"=>"praised for housing approvals"},
    #  {"name"=>"Scott Wiener", "sentiment"=>"positive", "intensity"=>2, "evidence"=>"supportive coverage of SB 35"}]

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [
        { name: "Mayor Breed", role: "subject" },
        { name: "Scott Wiener", role: "quoted" }
      ]
    )

    assert_equal 2, result[:figures_count]

    breed_mention = @analysis.reload.article_figure_mentions.joins(:figure)
      .find_by(figures: { canonical_name: "mayor breed" })
    assert_equal "positive", breed_mention.sentiment
    assert_equal 3, breed_mention.intensity
    assert_equal "praised for housing approvals", breed_mention.evidence

    wiener_mention = @analysis.article_figure_mentions.joins(:figure)
      .find_by(figures: { canonical_name: "scott wiener" })
    assert_equal "positive", wiener_mention.sentiment
    assert_equal 2, wiener_mention.intensity
  end

  test "leaves sentiment nil when no matching figure_sentiments entry" do
    @analysis.article_figure_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [
        { name: "Unknown Person Not In Sentiments", role: "mentioned" }
      ]
    )

    assert_equal 1, result[:figures_count]
    mention = @analysis.reload.article_figure_mentions.first
    assert_nil mention.sentiment
    assert_nil mention.intensity
    assert_nil mention.evidence
    assert_nil mention.framing
  end

  test "leaves sentiment nil when analysis has no figure_sentiments" do
    @analysis.update_columns(figure_sentiments: nil)
    @analysis.article_figure_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [{ name: "Some Person", role: "mentioned" }]
    )

    assert_equal 1, result[:figures_count]
    mention = @analysis.reload.article_figure_mentions.first
    assert_nil mention.sentiment
  end

  # ─────────────────────────────────────────────────────────
  # .match_sentiment (shared matching logic)
  # ─────────────────────────────────────────────────────────

  test "match_sentiment finds entry by canonical name" do
    sentiments = [
      { "name" => "Mayor Breed", "sentiment" => "positive", "intensity" => 3 },
      { "name" => "Dean Preston", "sentiment" => "negative", "intensity" => 4 }
    ]

    result = MentionExtractor.match_sentiment(sentiments, "mayor breed")
    assert_equal "positive", result["sentiment"]
    assert_equal 3, result["intensity"]
  end

  test "match_sentiment handles case and whitespace differences" do
    sentiments = [
      { "name" => "  London  Breed  ", "sentiment" => "negative", "intensity" => 2 }
    ]

    result = MentionExtractor.match_sentiment(sentiments, "london breed")
    assert_equal "negative", result["sentiment"]
  end

  test "match_sentiment returns nil for no match" do
    sentiments = [
      { "name" => "Someone Else", "sentiment" => "positive", "intensity" => 1 }
    ]

    result = MentionExtractor.match_sentiment(sentiments, "london breed")
    assert_nil result
  end

  test "match_sentiment returns nil for nil inputs" do
    assert_nil MentionExtractor.match_sentiment(nil, "london breed")
    assert_nil MentionExtractor.match_sentiment([], nil)
    assert_nil MentionExtractor.match_sentiment([], "")
  end

  test "match_sentiment skips non-hash entries" do
    sentiments = ["garbage", nil, { "name" => "Valid", "sentiment" => "neutral" }]

    result = MentionExtractor.match_sentiment(sentiments, "valid")
    assert_equal "neutral", result["sentiment"]
  end

  test "match_sentiment handles symbol keys" do
    sentiments = [
      { name: "Garry Tan", sentiment: "positive", intensity: 5 }
    ]

    result = MentionExtractor.match_sentiment(sentiments, "garry tan")
    assert_equal "positive", result[:sentiment]
  end

  # ─────────────────────────────────────────────────────────
  # Entity sentiment propagation from entity_sentiments JSONB
  # ─────────────────────────────────────────────────────────

  test "propagates sentiment data from entity_sentiments JSONB" do
    @analysis.article_entity_mentions.destroy_all

    # The growsf_housing_analysis fixture has entity_sentiments:
    # [{"name"=>"Y Combinator", "sentiment"=>"positive", "intensity"=>2, "evidence"=>"praised as housing advocacy backer", "framing"=>"praised"}]

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_entities: [
        { name: "Y Combinator", entity_type: "company", role: "mentioned" }
      ]
    )

    assert_equal 1, result[:entities_count]

    mention = @analysis.reload.article_entity_mentions.joins(:entity)
      .find_by(entities: { canonical_name: "y combinator" })
    assert_equal "positive", mention.sentiment
    assert_equal 2, mention.intensity
    assert_equal "praised as housing advocacy backer", mention.evidence
    assert_equal "praised", mention.framing
  end

  test "leaves entity sentiment nil when no matching entity_sentiments entry" do
    @analysis.article_entity_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_entities: [
        { name: "Unknown Corp Not In Sentiments", entity_type: "company", role: "mentioned" }
      ]
    )

    assert_equal 1, result[:entities_count]
    mention = @analysis.reload.article_entity_mentions.first
    assert_nil mention.sentiment
    assert_nil mention.intensity
    assert_nil mention.evidence
    assert_nil mention.framing
  end

  test "normalizes invalid figure framing to nil" do
    @analysis.update_columns(
      figure_sentiments: [{ "name" => "Garry Tan", "sentiment" => "positive", "intensity" => 3, "evidence" => "praised", "framing" => "ally" }]
    )
    @analysis.article_figure_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_figures: [{ name: "Garry Tan", role: "quoted" }]
    )

    assert_equal 1, result[:figures_count]
    mention = @analysis.reload.article_figure_mentions.first
    assert_equal "positive", mention.sentiment
    assert_nil mention.framing, "Invalid framing 'ally' should be normalized to nil"
  end

  test "normalizes invalid entity framing to nil" do
    @analysis.update_columns(
      entity_sentiments: [{ "name" => "Y Combinator", "sentiment" => "positive", "intensity" => 2, "evidence" => "praised", "framing" => "heroic" }]
    )
    @analysis.article_entity_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_entities: [{ name: "Y Combinator", entity_type: "company", role: "mentioned" }]
    )

    assert_equal 1, result[:entities_count]
    mention = @analysis.reload.article_entity_mentions.joins(:entity)
      .find_by(entities: { canonical_name: "y combinator" })
    assert_equal "positive", mention.sentiment
    assert_nil mention.framing, "Invalid framing 'heroic' should be normalized to nil"
  end

  test "leaves entity sentiment nil when analysis has no entity_sentiments" do
    @analysis.update_columns(entity_sentiments: nil)
    @analysis.article_entity_mentions.destroy_all

    result = MentionExtractor.extract!(
      @analysis,
      mentioned_entities: [{ name: "Some Corp", entity_type: "company", role: "mentioned" }]
    )

    assert_equal 1, result[:entities_count]
    mention = @analysis.reload.article_entity_mentions.first
    assert_nil mention.sentiment
  end
end
