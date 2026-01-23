require "test_helper"

class TweetLinkTest < ActiveSupport::TestCase
  setup do
    @positive_link = tweet_links(:garry_to_growsf)
    @neutral_link = tweet_links(:growsf_to_article)
    @negative_link = tweet_links(:opposition_dunk)
  end

  # Validations
  test "validates uniqueness of linked_content per x_account" do
    duplicate = TweetLink.new(
      tweet: content_sources(:garry_tweet),
      linked_content: @positive_link.linked_content,
      x_account: @positive_link.x_account
    )
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:linked_content_id], "has already been taken"
  end

  test "valid with required attributes" do
    link = TweetLink.new(
      tweet: content_sources(:opposition_tweet),
      linked_content: content_sources(:unscored_article),
      x_account: x_accounts(:garrytan),
      sentiment: :positive
    )
    assert link.valid?
  end

  # Enums
  test "sentiment enum works correctly" do
    assert @positive_link.positive?
    assert @neutral_link.neutral?
    assert @negative_link.negative?
  end

  test "sentiment values are correct integers" do
    assert_equal 1, TweetLink.sentiments[:positive]
    assert_equal 0, TweetLink.sentiments[:neutral]
    assert_equal(-1, TweetLink.sentiments[:negative])
  end

  # Affinity influence calculation
  test "positive tweet from high-affinity account returns positive influence" do
    # Garry (100) * positive (1) = 100
    assert_equal 100, @positive_link.affinity_influence
  end

  test "neutral tweet returns zero influence" do
    # GrowSF (100) * neutral (0) = 0
    assert_equal 0, @neutral_link.affinity_influence
  end

  test "negative tweet from opposition account returns positive influence" do
    # Opposition (-80) * negative (-1) = 80 (enemies dunking = good)
    assert_equal 80, @negative_link.affinity_influence
  end

  test "negative tweet from ally would return negative influence" do
    @positive_link.sentiment = :negative
    # Garry (100) * negative (-1) = -100
    assert_equal(-100, @positive_link.affinity_influence)
  end

  test "positive tweet from opposition returns negative influence" do
    @negative_link.sentiment = :positive
    # Opposition (-80) * positive (1) = -80 (enemies liking = bad)
    assert_equal(-80, @negative_link.affinity_influence)
  end

  # Associations
  test "belongs to tweet (content_source)" do
    assert_equal content_sources(:garry_tweet), @positive_link.tweet
  end

  test "belongs to linked_content (content_source)" do
    assert_equal content_sources(:growsf_article), @positive_link.linked_content
  end

  test "belongs to x_account" do
    assert_equal x_accounts(:garrytan), @positive_link.x_account
  end

  # to_s
  test "to_s shows account and linked content" do
    result = @positive_link.to_s
    assert_includes result, "@garrytan"
  end
end
