require "test_helper"

class EntityTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # Canonicalization
  # ─────────────────────────────────────────────────────────

  test "canonicalize strips and downcases" do
    assert_equal "y combinator", Entity.canonicalize("  Y  Combinator  ")
  end

  test "canonicalize returns nil for blank" do
    assert_nil Entity.canonicalize("")
    assert_nil Entity.canonicalize(nil)
  end

  # ─────────────────────────────────────────────────────────
  # find_or_create_by_name
  # ─────────────────────────────────────────────────────────

  test "find_or_create_by_name creates new entity" do
    entity = Entity.find_or_create_by_name("OpenAI", entity_type: "company")
    assert entity.persisted?
    assert_equal "OpenAI", entity.name
    assert_equal "openai", entity.canonical_name
    assert_equal "openai", entity.slug
    assert_equal "company", entity.entity_type
  end

  test "find_or_create_by_name returns existing entity for same canonical name" do
    existing = entities(:y_combinator)
    found = Entity.find_or_create_by_name("  y  combinator  ")
    assert_equal existing.id, found.id
  end

  test "find_or_create_by_name updates entity_type if blank" do
    entity = Entity.create!(name: "Unknown Org", canonical_name: "unknown org", slug: "unknown-org")
    assert_nil entity.entity_type

    found = Entity.find_or_create_by_name("Unknown Org", entity_type: "nonprofit")
    assert_equal "nonprofit", found.reload.entity_type
  end

  test "find_or_create_by_name does not overwrite existing entity_type" do
    existing = entities(:y_combinator)
    assert_equal "company", existing.entity_type

    found = Entity.find_or_create_by_name("Y Combinator", entity_type: "nonprofit")
    assert_equal "company", found.reload.entity_type
  end

  test "find_or_create_by_name returns nil for blank name" do
    assert_nil Entity.find_or_create_by_name("")
    assert_nil Entity.find_or_create_by_name(nil)
  end

  # ─────────────────────────────────────────────────────────
  # Associations
  # ─────────────────────────────────────────────────────────

  test "has article_analyses through mentions" do
    entity = entities(:y_combinator)
    assert_includes entity.article_analyses, article_analyses(:growsf_housing_analysis)
  end

  # ─────────────────────────────────────────────────────────
  # Scopes
  # ─────────────────────────────────────────────────────────

  test "with_sentiment_stats returns sentiment computed columns" do
    results = Entity.with_sentiment_stats
    yc = results.find { |e| e.id == entities(:y_combinator).id }
    assert yc.present?
    assert_respond_to yc, :mention_count
    assert_respond_to yc, :positive_count
    assert_respond_to yc, :negative_count
    assert_respond_to yc, :neutral_count
    assert_respond_to yc, :avg_intensity
    assert_respond_to yc, :dominant_framing
    assert_respond_to yc, :publication_count
    assert yc.mention_count.to_i >= 1
    assert yc.positive_count.to_i >= 1
  end

  test "search filters by name" do
    results = Entity.search("combinator")
    assert_includes results, entities(:y_combinator)
    assert_not_includes results, entities(:sf_planning)
  end

  # ─────────────────────────────────────────────────────────
  # publication_stats
  # ─────────────────────────────────────────────────────────

  test "publication_sentiment_stats returns per-publication sentiment breakdown" do
    entity = entities(:sf_planning)
    stats = entity.publication_sentiment_stats.to_a
    assert stats.respond_to?(:each)
    if stats.any?
      pub = stats.first
      assert_respond_to pub, :mention_count
      assert_respond_to pub, :positive_count
      assert_respond_to pub, :negative_count
      assert_respond_to pub, :avg_intensity
      assert_respond_to pub, :dominant_framing
    end
  end
end
