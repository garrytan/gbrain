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
end
