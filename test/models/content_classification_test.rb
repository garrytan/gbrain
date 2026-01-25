require "test_helper"

class ContentClassificationTest < ActiveSupport::TestCase
  setup do
    @garry_tweet = content_sources(:garry_tweet)
    @growsf_article = content_sources(:growsf_article)
    @housing = channels(:housing)
    @public_safety = channels(:public_safety)
    @classification = content_classifications(:garry_tweet_housing)
  end

  # Validations
  test "validates confidence in range" do
    @classification.confidence = 1.5
    assert_not @classification.valid?

    @classification.confidence = -0.1
    assert_not @classification.valid?

    @classification.confidence = 0.5
    assert @classification.valid?
  end

  test "validates classification_source inclusion" do
    @classification.classification_source = "invalid"
    assert_not @classification.valid?
    assert_includes @classification.errors[:classification_source], "is not included in the list"
  end

  test "validates unique content_source and channel combination" do
    dup = ContentClassification.new(
      content_source: @garry_tweet,
      channel: @housing,
      confidence: 0.9,
      classification_source: "llm"
    )
    assert_not dup.valid?
    assert_includes dup.errors[:content_source_id], "has already been taken"
  end

  test "allows same channel for different content sources" do
    cc = ContentClassification.new(
      content_source: content_sources(:news_article),
      channel: @housing,
      confidence: 0.8,
      classification_source: "llm"
    )
    assert cc.valid?
  end

  test "allows same content source for different channels" do
    cc = ContentClassification.new(
      content_source: @garry_tweet,
      channel: @public_safety,
      confidence: 0.7,
      classification_source: "keyword"
    )
    assert cc.valid?
  end

  # Scopes
  test "high_confidence scope returns classifications >= 0.8" do
    high = ContentClassification.high_confidence
    high.each do |cc|
      assert cc.confidence >= 0.8
    end
  end

  test "by_source scope filters by classification_source" do
    keyword = ContentClassification.by_source("keyword")
    keyword.each do |cc|
      assert_equal "keyword", cc.classification_source
    end
  end

  # Class methods
  test "classify_source creates classifications for channels" do
    source = content_sources(:unscored_article)
    channels = [@housing, @public_safety]

    ContentClassification.classify_source(
      source,
      channels: channels,
      source: "keyword",
      confidence: 0.95,
      reasoning: "Test classification"
    )

    assert_equal 2, source.content_classifications.count
    source.content_classifications.each do |cc|
      assert_equal "keyword", cc.classification_source
      assert_equal 0.95, cc.confidence
      assert_equal "Test classification", cc.reasoning
    end
  end

  test "classify_source is idempotent" do
    source = content_sources(:unscored_article)

    # Classify twice
    2.times do
      ContentClassification.classify_source(
        source,
        channels: [@housing],
        source: "keyword"
      )
    end

    # Should only have one classification
    assert_equal 1, source.content_classifications.where(channel: @housing).count
  end

  # Associations
  test "belongs to content_source" do
    assert_equal @garry_tweet, @classification.content_source
  end

  test "belongs to channel" do
    assert_equal @housing, @classification.channel
  end
end
