require "test_helper"

class UserChannelPreferenceTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @housing_channel = channels(:housing)
    @public_safety_channel = channels(:public_safety)
  end

  test "validates stance presence and inclusion" do
    pref = UserChannelPreference.new(user: @user, channel: @housing_channel)

    assert_not pref.valid?
    assert pref.errors[:stance].any?

    pref.stance = "invalid"
    assert_not pref.valid?

    pref.stance = "support"
    assert pref.valid?
  end

  test "validates confidence range" do
    pref = UserChannelPreference.new(
      user: @user,
      channel: @housing_channel,
      stance: "support",
      confidence: 150
    )
    assert_not pref.valid?
    assert pref.errors[:confidence].any?

    pref.confidence = 75
    assert pref.valid?
  end

  test "validates uniqueness of user and channel combination" do
    UserChannelPreference.create!(
      user: @user,
      channel: @housing_channel,
      stance: "support"
    )

    duplicate = UserChannelPreference.new(
      user: @user,
      channel: @housing_channel,
      stance: "oppose"
    )

    assert_not duplicate.valid?
    assert duplicate.errors[:user_id].any?
  end

  test "upsert_preference creates new preference" do
    assert_difference "UserChannelPreference.count", 1 do
      pref = UserChannelPreference.upsert_preference(
        user: @user,
        channel: @housing_channel,
        stance: "support",
        confidence: 80,
        source: "profile_issue",
        reasoning: "Supports more housing"
      )

      assert_equal "support", pref.stance
      assert_equal 80, pref.confidence
      assert_equal "profile_issue", pref.source
    end
  end

  test "upsert_preference updates existing preference with higher confidence" do
    existing = UserChannelPreference.create!(
      user: @user,
      channel: @housing_channel,
      stance: "interested",
      confidence: 50
    )

    assert_no_difference "UserChannelPreference.count" do
      pref = UserChannelPreference.upsert_preference(
        user: @user,
        channel: @housing_channel,
        stance: "support",
        confidence: 80
      )

      assert_equal existing.id, pref.id
      assert_equal "support", pref.stance
      assert_equal 80, pref.confidence  # Higher confidence kept
    end
  end

  test "upsert_preference keeps higher existing confidence" do
    existing = UserChannelPreference.create!(
      user: @user,
      channel: @housing_channel,
      stance: "support",
      confidence: 90
    )

    pref = UserChannelPreference.upsert_preference(
      user: @user,
      channel: @housing_channel,
      stance: "support",
      confidence: 60  # Lower than existing
    )

    assert_equal 90, pref.confidence  # Kept higher confidence
  end

  test "scopes filter correctly" do
    UserChannelPreference.create!(user: @user, channel: @housing_channel, stance: "support", confidence: 80)
    UserChannelPreference.create!(user: @user, channel: @public_safety_channel, stance: "oppose", confidence: 60)

    assert_equal 1, @user.channel_preferences.support.count
    assert_equal 1, @user.channel_preferences.oppose.count
    assert_equal 1, @user.channel_preferences.high_confidence.count
  end

  # ─────────────────────────────────────────────────────────
  # Cache invalidation
  # ─────────────────────────────────────────────────────────

  test "invalidates interest embeddings cache on create" do
    cache_key = "user_interest_embeddings:#{@user.id}"

    with_caching do
      Rails.cache.write(cache_key, [make_embedding(1.0)])
      assert Rails.cache.exist?(cache_key), "Cache should exist before create"

      UserChannelPreference.create!(user: @user, channel: @housing_channel, stance: "support", confidence: 80)

      assert_not Rails.cache.exist?(cache_key), "Cache should be invalidated after create"
    end
  end

  test "invalidates interest embeddings cache on update" do
    pref = UserChannelPreference.create!(user: @user, channel: @housing_channel, stance: "interested", confidence: 50)
    cache_key = "user_interest_embeddings:#{@user.id}"

    with_caching do
      Rails.cache.write(cache_key, [make_embedding(1.0)])
      assert Rails.cache.exist?(cache_key), "Cache should exist before update"

      pref.update!(stance: "support")

      assert_not Rails.cache.exist?(cache_key), "Cache should be invalidated after update"
    end
  end

  test "invalidates interest embeddings cache on destroy" do
    pref = UserChannelPreference.create!(user: @user, channel: @housing_channel, stance: "support", confidence: 80)
    cache_key = "user_interest_embeddings:#{@user.id}"

    with_caching do
      Rails.cache.write(cache_key, [make_embedding(1.0)])
      assert Rails.cache.exist?(cache_key), "Cache should exist before destroy"

      pref.destroy!

      assert_not Rails.cache.exist?(cache_key), "Cache should be invalidated after destroy"
    end
  end
end
