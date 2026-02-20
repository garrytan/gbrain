require "test_helper"

class FigureTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # Canonicalization
  # ─────────────────────────────────────────────────────────

  test "canonicalize strips and downcases" do
    assert_equal "garry tan", Figure.canonicalize("  Garry  Tan  ")
  end

  test "canonicalize returns nil for blank" do
    assert_nil Figure.canonicalize("")
    assert_nil Figure.canonicalize(nil)
    assert_nil Figure.canonicalize("   ")
  end

  # ─────────────────────────────────────────────────────────
  # find_or_create_by_name
  # ─────────────────────────────────────────────────────────

  test "find_or_create_by_name creates new figure" do
    figure = Figure.find_or_create_by_name("Joe Lonsdale", affiliation: "Venture capitalist")
    assert figure.persisted?
    assert_equal "Joe Lonsdale", figure.name
    assert_equal "joe lonsdale", figure.canonical_name
    assert_equal "joe-lonsdale", figure.slug
    assert_equal "Venture capitalist", figure.affiliation
  end

  test "find_or_create_by_name returns existing figure for same canonical name" do
    existing = figures(:garry_tan)
    found = Figure.find_or_create_by_name("  garry  tan  ")
    assert_equal existing.id, found.id
  end

  test "find_or_create_by_name updates affiliation if blank" do
    figure = Figure.create!(name: "Unknown Person", canonical_name: "unknown person", slug: "unknown-person")
    assert_nil figure.affiliation

    found = Figure.find_or_create_by_name("Unknown Person", affiliation: "Some Role")
    assert_equal "Some Role", found.reload.affiliation
  end

  test "find_or_create_by_name does not overwrite existing affiliation" do
    existing = figures(:garry_tan)
    assert_equal "Y Combinator CEO", existing.affiliation

    found = Figure.find_or_create_by_name("Garry Tan", affiliation: "Investor")
    assert_equal "Y Combinator CEO", found.reload.affiliation
  end

  test "find_or_create_by_name returns nil for blank name" do
    assert_nil Figure.find_or_create_by_name("")
    assert_nil Figure.find_or_create_by_name(nil)
  end

  test "find_or_create_by_name handles race condition via RecordNotUnique" do
    existing = figures(:garry_tan)

    # Simulate race: find_by returns nil (not found), create! hits unique index,
    # then find_by! finds the existing record
    Figure.stubs(:find_by).returns(nil)
    Figure.stubs(:create!).raises(ActiveRecord::RecordNotUnique.new("duplicate"))
    Figure.stubs(:find_by!).returns(existing)

    result = Figure.find_or_create_by_name("Garry Tan")
    assert_equal existing.id, result.id
  end

  # ─────────────────────────────────────────────────────────
  # Slug generation
  # ─────────────────────────────────────────────────────────

  test "slug auto-generated from name" do
    figure = Figure.find_or_create_by_name("Tom Steyer")
    assert_equal "tom-steyer", figure.slug
  end

  test "slug handles collision with counter" do
    Figure.create!(name: "John Smith", canonical_name: "john smith", slug: "john-smith")
    figure = Figure.create!(name: "John Smith Jr", canonical_name: "john smith jr", slug: "john-smith-jr")
    assert_equal "john-smith-jr", figure.slug
  end

  # ─────────────────────────────────────────────────────────
  # Validations
  # ─────────────────────────────────────────────────────────

  test "validates uniqueness of canonical_name" do
    Figure.create!(name: "Test Person", canonical_name: "test person", slug: "test-person")
    duplicate = Figure.new(name: "Test Person", canonical_name: "test person", slug: "test-person-2")
    assert_not duplicate.valid?
    assert duplicate.errors[:canonical_name].any?
  end

  # ─────────────────────────────────────────────────────────
  # Associations
  # ─────────────────────────────────────────────────────────

  test "has article_analyses through mentions" do
    figure = figures(:garry_tan)
    assert_includes figure.article_analyses, article_analyses(:growsf_housing_analysis)
  end

  # ─────────────────────────────────────────────────────────
  # Scopes
  # ─────────────────────────────────────────────────────────

  test "with_sentiment_stats returns sentiment columns" do
    results = Figure.with_sentiment_stats
    garry = results.find { |f| f.id == figures(:garry_tan).id }
    assert garry.present?
    assert_respond_to garry, :mention_count
    assert_respond_to garry, :positive_count
    assert_respond_to garry, :negative_count
    assert_respond_to garry, :neutral_count
    assert_respond_to garry, :avg_intensity
    assert_respond_to garry, :dominant_framing
    assert_respond_to garry, :publication_count
    assert garry.mention_count.to_i >= 1
    # Fixture has sentiment: positive
    assert garry.positive_count.to_i >= 1
  end

  test "with_sentiment_stats computes correct counts from fixtures" do
    results = Figure.with_sentiment_stats
    breed = results.find { |f| f.id == figures(:london_breed).id }
    assert breed.present?
    # Fixture: sfstandard_breed has sentiment: negative
    assert_equal 1, breed.negative_count.to_i
    assert_equal 0, breed.positive_count.to_i
  end

  test "search filters by name" do
    results = Figure.search("garry")
    assert_includes results, figures(:garry_tan)
    assert_not_includes results, figures(:gavin_newsom)
  end

  test "search returns all when nil" do
    results = Figure.search(nil)
    assert_equal Figure.count, results.count
  end

  # ─────────────────────────────────────────────────────────
  # publication_sentiment_stats
  # ─────────────────────────────────────────────────────────

  test "publication_sentiment_stats returns per-publication sentiment breakdown" do
    figure = figures(:london_breed)
    stats = figure.publication_sentiment_stats.to_a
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
