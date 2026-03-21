require "test_helper"

class RetentionServiceTest < ActiveSupport::TestCase
  setup do
    @service = RetentionService.new
    RetentionSnapshot.delete_all
    # Use a Monday far in the past so existing fixtures don't collide
    @monday = Date.new(2020, 1, 6) # a Monday in Jan 2020
  end

  # ─── wau_user_ids ──────────────────────────────────────────

  test "article view with 60s+ duration qualifies user as WAU" do
    user = users(:verified_user)
    post = posts(:published_post)
    ArticleView.create!(user: user, post: post, visited_at: @monday + 1.day, duration_seconds: 90)

    ids = @service.wau_user_ids(@monday)
    assert_includes ids, user.id
  end

  test "article view under 60s does not qualify" do
    user = users(:verified_user)
    post = posts(:published_post)
    ArticleView.create!(user: user, post: post, visited_at: @monday + 1.day, duration_seconds: 30)

    ids = @service.wau_user_ids(@monday)
    assert_not_includes ids, user.id
  end

  test "chat message with role user qualifies user as WAU" do
    conversation = chat_conversations(:analytics_active)
    ChatMessage.create!(chat_conversation: conversation, role: "user", content: "hello", created_at: @monday + 2.days)

    ids = @service.wau_user_ids(@monday)
    assert_includes ids, conversation.user_id
  end

  test "chat message with role assistant does not qualify" do
    conversation = chat_conversations(:analytics_active)
    ChatMessage.create!(chat_conversation: conversation, role: "assistant", content: "hello", created_at: @monday + 2.days)

    ids = @service.wau_user_ids(@monday)
    assert_not_includes ids, conversation.user_id
  end

  test "confirmed event invitation for event occurring that week qualifies" do
    user = users(:admin_user)
    event = Event.create!(name: "Test Event #{SecureRandom.hex(4)}", event_date: @monday + 3.days, capacity: 50)
    EventInvitation.create!(event: event, user: user, status: "confirmed", invited_at: @monday)

    ids = @service.wau_user_ids(@monday)
    assert_includes ids, user.id
  ensure
    EventInvitation.where(event: event).delete_all
    event&.destroy
  end

  test "confirmed invitation for event in different week does not qualify" do
    user = users(:admin_user)
    event = Event.create!(name: "Other Event #{SecureRandom.hex(4)}", event_date: @monday + 14.days, capacity: 50)
    EventInvitation.create!(event: event, user: user, status: "confirmed", invited_at: @monday)

    ids = @service.wau_user_ids(@monday)
    assert_not_includes ids, user.id
  ensure
    EventInvitation.where(event: event).delete_all
    event&.destroy
  end

  test "awaiting_reply invitation does not qualify" do
    user = users(:admin_user)
    event = Event.create!(name: "Awaiting Event #{SecureRandom.hex(4)}", event_date: @monday + 3.days, capacity: 50)
    EventInvitation.create!(event: event, user: user, status: "awaiting_reply", invited_at: @monday)

    ids = @service.wau_user_ids(@monday)
    assert_not_includes ids, user.id
  ensure
    EventInvitation.where(event: event).delete_all
    event&.destroy
  end

  test "comment created that week qualifies user as WAU" do
    user = users(:verified_user)
    post = posts(:published_post)
    comment = Comment.new(user: user, post: post, body: "Great article!", created_at: @monday + 1.day)
    comment.save!(validate: false) # skip user_must_be_verified since fixture may not have membership

    ids = @service.wau_user_ids(@monday)
    assert_includes ids, user.id
  ensure
    comment&.destroy
  end

  test "user reply received that week qualifies user as WAU" do
    user = users(:verified_user)
    UserReply.create!(
      user: user,
      raw_body: "Great coverage",
      extracted_body: "Great coverage",
      from_email: "test@example.com",
      subject: "Re: Test",
      message_id: "<test-retention-#{SecureRandom.hex(4)}@mail.example.com>",
      processing_status: "processed",
      inbox_status: "pending",
      received_at: @monday + 2.days
    )

    ids = @service.wau_user_ids(@monday)
    assert_includes ids, user.id
  end

  test "activity outside the week range is excluded" do
    user = users(:verified_user)
    post = posts(:published_post)
    # Activity the week before
    ArticleView.create!(user: user, post: post, visited_at: @monday - 1.day, duration_seconds: 120)

    ids = @service.wau_user_ids(@monday)
    assert_not_includes ids, user.id
  end

  test "user with multiple signals counted once" do
    user = users(:verified_user)
    post = posts(:published_post)
    conversation = chat_conversations(:analytics_active)

    ArticleView.create!(user: user, post: post, visited_at: @monday + 1.day, duration_seconds: 90)
    # Only add chat message if the conversation belongs to this user
    if conversation.user_id == user.id
      ChatMessage.create!(chat_conversation: conversation, role: "user", content: "test", created_at: @monday + 2.days)
    end

    ids = @service.wau_user_ids(@monday)
    assert_equal 1, ids.count(user.id), "User should appear exactly once"
  end

  # ─── compute_week ──────────────────────────────────────────

  test "compute_week creates a snapshot with correct data" do
    user = users(:verified_user)
    post = posts(:published_post)
    ArticleView.create!(user: user, post: post, visited_at: @monday + 1.day, duration_seconds: 90)

    snapshot = @service.compute_week(@monday)

    assert_equal @monday, snapshot.week_start
    assert_equal 1, snapshot.wau_count
    assert_includes snapshot.wau_user_ids, user.id
  end

  test "compute_week upserts existing snapshot" do
    RetentionSnapshot.create!(week_start: @monday, wau_count: 99, wau_user_ids: [999])

    user = users(:verified_user)
    post = posts(:published_post)
    ArticleView.create!(user: user, post: post, visited_at: @monday + 1.day, duration_seconds: 90)

    snapshot = @service.compute_week(@monday)

    assert_equal 1, RetentionSnapshot.where(week_start: @monday).count
    assert_includes snapshot.wau_user_ids, user.id
    assert_not_includes snapshot.wau_user_ids, 999
  end

  # ─── dashboard_data ────────────────────────────────────────

  test "dashboard_data returns cohort matrix with correct retention" do
    week1 = @monday
    week2 = @monday + 1.week
    week3 = @monday + 2.weeks

    # Cohort in week1: users 1, 2, 3
    RetentionSnapshot.create!(week_start: week1, wau_count: 3, wau_user_ids: [1, 2, 3])
    # Week2: users 1, 2 returned (user 3 dropped)
    RetentionSnapshot.create!(week_start: week2, wau_count: 3, wau_user_ids: [1, 2, 4])
    # Week3: user 1 returned (user 2 dropped)
    RetentionSnapshot.create!(week_start: week3, wau_count: 2, wau_user_ids: [1, 5])

    # Stub current week to be after all snapshots
    travel_to(week3 + 1.week + 1.day) do
      data = @service.build_dashboard_data

      cohorts = data[:cohorts]
      assert_equal 3, cohorts.size

      # Week1 cohort: W0=100%, W1=66.7% (2/3), W2=33.3% (1/3)
      week1_cohort = cohorts.find { |c| c[:week_label] == week1.strftime("%-m/%-d") }
      assert_equal [100.0, 66.7, 33.3], week1_cohort[:retention]
      assert_equal 3, week1_cohort[:wau_count]

      # Week2 cohort: W0=100%, W1=33.3% (1/3 — only user 1 in week3)
      week2_cohort = cohorts.find { |c| c[:week_label] == week2.strftime("%-m/%-d") }
      assert_equal [100.0, 33.3], week2_cohort[:retention]

      # Week3 cohort: W0=100% only (no following week data)
      week3_cohort = cohorts.find { |c| c[:week_label] == week3.strftime("%-m/%-d") }
      assert_equal [100.0], week3_cohort[:retention]
    end
  end

  test "dashboard_data handles zero-WAU week without division by zero" do
    RetentionSnapshot.create!(week_start: @monday, wau_count: 0, wau_user_ids: [])

    travel_to(@monday + 2.weeks) do
      data = @service.build_dashboard_data
      assert_equal [], data[:cohorts] # empty cohort_ids → skipped
    end
  end

  test "dashboard_data returns empty cohorts when no snapshots exist" do
    travel_to(@monday + 1.day) do
      data = @service.build_dashboard_data
      assert_equal [], data[:cohorts]
      assert_kind_of Integer, data[:current_wau]
    end
  end

  test "dashboard_data newer cohorts have fewer retention columns" do
    5.times do |i|
      week = @monday + i.weeks
      RetentionSnapshot.create!(week_start: week, wau_count: 10, wau_user_ids: (1..10).to_a)
    end

    travel_to(@monday + 6.weeks) do
      data = @service.build_dashboard_data
      cohorts = data[:cohorts]

      # Oldest cohort should have the most retention entries
      assert cohorts.first[:retention].size > cohorts.last[:retention].size
    end
  end

  test "dashboard_data includes wau_range string" do
    travel_to(@monday + 1.day) do
      data = @service.build_dashboard_data
      assert data.key?(:wau_range)
      # Format: "m/d–m/d"
      wau_start = (Date.current - 6.days).strftime("%-m/%-d")
      wau_end = Date.current.strftime("%-m/%-d")
      assert_equal "#{wau_start}\u2013#{wau_end}", data[:wau_range]
    end
  end

  # ─── rolling_wau ──────────────────────────────────────────

  test "rolling_wau counts activity from last 7 days" do
    user = users(:verified_user)
    post = posts(:published_post)
    today = @monday + 3.days # a Thursday

    travel_to(today) do
      # Activity 2 days ago (within rolling window)
      ArticleView.create!(user: user, post: post, visited_at: today - 2.days, duration_seconds: 90)
      assert_equal 1, @service.rolling_wau

      # Activity 8 days ago (outside rolling window)
      other_user = users(:admin_user)
      ArticleView.create!(user: other_user, post: post, visited_at: today - 8.days, duration_seconds: 90)
      assert_equal 1, @service.rolling_wau, "Activity older than 7 days should not be counted"
    end
  end

  # ─── backfill ──────────────────────────────────────────────

  test "backfill creates snapshots for N completed weeks" do
    travel_to(@monday + 3.weeks + 1.day) do
      @service.backfill(weeks: 3)

      assert_equal 3, RetentionSnapshot.count
      3.times do |i|
        week = (@monday + 3.weeks) - (i + 1).weeks
        assert RetentionSnapshot.exists?(week_start: week), "Expected snapshot for #{week}"
      end
    end
  end
end
