require "test_helper"

class ReadingChannelSyncServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @post = posts(:published_post)
    @housing_channel = channels(:housing)
    @service = ReadingChannelSyncService.new
  end

  test "creates interested preference when user has 2+ engaged reads in a channel" do
    # Create post classification linking post to housing channel
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)

    # Create 2 engaged reads
    2.times do |i|
      ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: i.days.ago)
    end

    assert_difference "UserChannelPreference.count", 1 do
      @service.sync_all
    end

    pref = UserChannelPreference.find_by(user: @user, channel: @housing_channel)
    assert_equal "interested", pref.stance
    assert_equal "reading_behavior", pref.source
    assert_equal 40, pref.confidence
    assert_includes pref.reasoning, "Read 2 articles"
  end

  test "does not create preference for fewer than 2 reads" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)
    ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: Time.current)

    assert_no_difference "UserChannelPreference.count" do
      @service.sync_all
    end
  end

  test "does not create preference for short reads (under 30s)" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)
    3.times do |i|
      ArticleView.create!(user: @user, post: @post, duration_seconds: 10, visited_at: i.days.ago)
    end

    assert_no_difference "UserChannelPreference.count" do
      @service.sync_all
    end
  end

  test "does not overwrite explicit preferences" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)
    3.times do |i|
      ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: i.days.ago)
    end

    # Create explicit preference first
    UserChannelPreference.create!(
      user: @user, channel: @housing_channel,
      stance: "support", confidence: 80,
      source: "profile_issue", reasoning: "User stated support"
    )

    results = @service.sync_all
    assert_equal 1, results[:skipped]

    # Explicit preference unchanged
    pref = UserChannelPreference.find_by(user: @user, channel: @housing_channel)
    assert_equal "support", pref.stance
    assert_equal "profile_issue", pref.source
  end

  test "updates existing reading_behavior preferences" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)

    # Create existing reading_behavior preference
    UserChannelPreference.create!(
      user: @user, channel: @housing_channel,
      stance: "interested", confidence: 40,
      source: "reading_behavior", reasoning: "Read 2 articles"
    )

    # Now add more reads to increase confidence
    6.times do |i|
      ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: i.days.ago)
    end

    assert_no_difference "UserChannelPreference.count" do
      @service.sync_all
    end

    pref = UserChannelPreference.find_by(user: @user, channel: @housing_channel)
    assert_equal 70, pref.confidence
    assert_includes pref.reasoning, "Read 6 articles"
  end

  test "scales confidence by read count" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)

    # 10+ reads = 90 confidence
    12.times do |i|
      ArticleView.create!(user: @user, post: @post, duration_seconds: 45, visited_at: i.days.ago)
    end

    @service.sync_all

    pref = UserChannelPreference.find_by(user: @user, channel: @housing_channel)
    assert_equal 90, pref.confidence
  end

  test "ignores reads older than lookback period" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)

    # Old reads outside 30-day window
    3.times do |i|
      ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: 35.days.ago + i.hours)
    end

    assert_no_difference "UserChannelPreference.count" do
      @service.sync_all
    end
  end

  # sync_digest_clicks tests

  test "sync_digest_clicks creates preference from clicked digest link" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)

    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "clicked",
      clicked_url: "https://garryslist.org/posts/#{@post.slug}",
      user: @user,
      created_at: 5.days.ago
    )

    assert_difference "UserChannelPreference.count", 1 do
      @service.sync_digest_clicks
    end

    pref = UserChannelPreference.find_by(user: @user, channel: @housing_channel)
    assert_equal "interested", pref.stance
    assert_equal "digest_click", pref.source
    assert_equal 80, pref.confidence
    assert_includes pref.reasoning, @post.title
  end

  test "sync_digest_clicks does not overwrite explicit preferences" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)

    UserChannelPreference.create!(
      user: @user, channel: @housing_channel,
      stance: "support", confidence: 90,
      source: "profile_issue", reasoning: "Explicit support"
    )

    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "clicked",
      clicked_url: "https://garryslist.org/posts/#{@post.slug}",
      user: @user,
      created_at: 3.days.ago
    )

    results = @service.sync_digest_clicks
    assert_equal 1, results[:skipped]

    pref = UserChannelPreference.find_by(user: @user, channel: @housing_channel)
    assert_equal "profile_issue", pref.source
    assert_equal 90, pref.confidence
  end

  test "sync_digest_clicks updates existing digest_click preference to higher confidence" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)

    UserChannelPreference.create!(
      user: @user, channel: @housing_channel,
      stance: "interested", confidence: 50,
      source: "digest_click", reasoning: "Old click"
    )

    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "clicked",
      clicked_url: "https://garryslist.org/posts/#{@post.slug}",
      user: @user,
      created_at: 2.days.ago
    )

    assert_no_difference "UserChannelPreference.count" do
      @service.sync_digest_clicks
    end

    pref = UserChannelPreference.find_by(user: @user, channel: @housing_channel)
    assert_equal 80, pref.confidence
  end

  test "sync_digest_clicks ignores non-garryslist URLs" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)

    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "clicked",
      clicked_url: "https://google.com/search?q=housing",
      user: @user,
      created_at: 3.days.ago
    )

    assert_no_difference "UserChannelPreference.count" do
      @service.sync_digest_clicks
    end
  end

  test "sync_digest_clicks ignores old click events" do
    PostClassification.create!(post: @post, channel: @housing_channel, confidence: 1.0)

    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "clicked",
      clicked_url: "https://garryslist.org/posts/#{@post.slug}",
      user: @user,
      created_at: 35.days.ago
    )

    assert_no_difference "UserChannelPreference.count" do
      @service.sync_digest_clicks
    end
  end

  test "sync_digest_clicks skips system channels" do
    system_channel = channels(:ignored)
    PostClassification.create!(post: @post, channel: system_channel, confidence: 1.0)

    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "clicked",
      clicked_url: "https://garryslist.org/posts/#{@post.slug}",
      user: @user,
      created_at: 3.days.ago
    )

    assert_no_difference "UserChannelPreference.count" do
      @service.sync_digest_clicks
    end
  end
end
