require "test_helper"

# Verifies that analytics are captured on the request path.
#
# PostMetricsSync and AhoyPruneJob both assume ahoy_events/ahoy_visits
# rows exist — if PostsController#show stops emitting them, our pageview
# counts and median time-on-page silently go to zero. These tests pin
# the capture side so a regression fails CI loudly.
class PostsControllerAhoyTest < ActionDispatch::IntegrationTest
  UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

  setup do
    Ahoy::Event.delete_all
    Ahoy::Visit.delete_all
    @admin = users(:admin_user)
    @published_post = Post.create!(
      title: "Tracked Post",
      status: "published",
      visibility: "public",
      author: @admin
    )
  end

  teardown do
    Ahoy::Event.delete_all
    Ahoy::Visit.delete_all
  end

  test "GET /posts/:slug records a $pageview event with the post slug" do
    get post_path(@published_post.slug), headers: { "User-Agent" => UA }
    assert_response :success

    event = Ahoy::Event.where(name: "$pageview").last
    assert_not_nil event, "expected a $pageview event to be recorded"
    assert_equal @published_post.slug, event.properties["slug"]
  end

  test "GET /posts/:slug opens an Ahoy::Visit" do
    get post_path(@published_post.slug), headers: { "User-Agent" => UA }
    assert_response :success

    assert_equal 1, Ahoy::Visit.count, "expected exactly one visit to be recorded"
  end

  test "GET /posts/:slug stamps newsroom_id on the event" do
    get post_path(@published_post.slug), headers: { "User-Agent" => UA }
    assert_response :success

    event = Ahoy::Event.where(name: "$pageview").last
    assert_not_nil event.newsroom_id, "expected newsroom_id to be stamped from Current.newsroom"
  end

  test "404 on unknown slug does NOT record a pageview" do
    get post_path("does-not-exist"), headers: { "User-Agent" => UA }
    assert_response :not_found

    assert_equal 0, Ahoy::Event.where(name: "$pageview").count,
      "404s should not contribute to pageview counts"
  end

  test "guest fetching a draft post does NOT record a pageview" do
    draft = Post.create!(
      title: "Draft Not Yet Public",
      status: "draft",
      visibility: "public",
      author: @admin
    )

    get post_path(draft.slug), headers: { "User-Agent" => UA }
    assert_response :not_found

    assert_equal 0, Ahoy::Event.where(name: "$pageview").count,
      "draft views by guests should not contribute to pageview counts"
  end

  test "hidden post view records a pageview (hidden means unlisted-but-live)" do
    hidden = Post.create!(
      title: "Hidden Live Post",
      status: "hidden",
      visibility: "public",
      author: @admin
    )

    get post_path(hidden.slug), headers: { "User-Agent" => UA }
    assert_response :success

    assert_equal 1, Ahoy::Event.where(name: "$pageview").count
    event = Ahoy::Event.where(name: "$pageview").last
    assert_equal hidden.slug, event.properties["slug"]
  end

  test "two requests within a visit window open only one Ahoy::Visit" do
    other = Post.create!(
      title: "Second Post",
      status: "published",
      visibility: "public",
      author: @admin
    )

    get post_path(@published_post.slug), headers: { "User-Agent" => UA }
    assert_response :success
    get post_path(other.slug), headers: { "User-Agent" => UA }
    assert_response :success

    assert_equal 1, Ahoy::Visit.count, "consecutive requests reuse the visit"
    assert_equal 2, Ahoy::Event.where(name: "$pageview").count
  end

  # ─────────────────────────────────────────────────────────
  # Failure resilience — analytics outages MUST NOT break the page.
  # ─────────────────────────────────────────────────────────

  test "analytics DB failure during write does NOT break the page" do
    # Simulate a dead/slow analytics DB: Ahoy::Event.create! raises a
    # connection error. In prod, Ahoy::Tracker#track rescues and hands
    # off to Safely (which reports to Sentry). Stub Rails.env so the
    # prod rescue path is exercised instead of Ahoy's test-env re-raise.
    Rails.env.stubs(:test?).returns(false)
    Ahoy::Event.stubs(:create!).raises(ActiveRecord::ConnectionNotEstablished.new("analytics DB down"))
    Ahoy::Visit.stubs(:create!).raises(ActiveRecord::ConnectionNotEstablished.new("analytics DB down"))

    # Expect the exception to get reported, not swallowed silently.
    Safely.expects(:report_exception).at_least_once

    get post_path(@published_post.slug), headers: { "User-Agent" => UA }

    # The user's page still renders successfully.
    assert_response :success
    assert_match @published_post.title, response.body
  end

  test "pool-exhausted / checkout timeout does NOT break the page" do
    Rails.env.stubs(:test?).returns(false)
    Ahoy::Event.stubs(:create!).raises(ActiveRecord::ConnectionTimeoutError.new("could not obtain a connection within 2.0 seconds"))
    Ahoy::Visit.stubs(:create!).raises(ActiveRecord::ConnectionTimeoutError.new("could not obtain a connection within 2.0 seconds"))

    Safely.expects(:report_exception).at_least_once

    get post_path(@published_post.slug), headers: { "User-Agent" => UA }

    assert_response :success
  end

  test "statement canceled (timeout on slow write) does NOT break the page" do
    Rails.env.stubs(:test?).returns(false)
    Ahoy::Event.stubs(:create!).raises(ActiveRecord::StatementInvalid.new("PG::QueryCanceled: ERROR: canceling statement due to statement timeout"))
    Ahoy::Visit.stubs(:create!).raises(ActiveRecord::StatementInvalid.new("PG::QueryCanceled: ERROR: canceling statement due to statement timeout"))

    Safely.expects(:report_exception).at_least_once

    get post_path(@published_post.slug), headers: { "User-Agent" => UA }

    assert_response :success
  end
end
