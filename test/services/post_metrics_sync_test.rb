require "test_helper"

class PostMetricsSyncTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list) if respond_to?(:newsrooms)

    @post1 = Post.create!(title: "Post One", author: @admin, status: "published", visibility: "public")
    @post2 = Post.create!(title: "Post Two", author: @admin, status: "published", visibility: "public")

    Ahoy::Event.delete_all
    Ahoy::Visit.delete_all
  end

  teardown do
    Ahoy::Event.delete_all
    Ahoy::Visit.delete_all
  end

  test "PostMetricsSyncJob has limits_concurrency" do
    assert_not_nil PostMetricsSyncJob.concurrency_key
  end

  test "sync_all rolls up pageview counts per slug" do
    visit = create_visit
    create_pageview(visit: visit, slug: @post1.slug, at: 2.hours.ago)
    create_pageview(visit: visit, slug: @post1.slug, at: 1.hour.ago)
    create_pageview(visit: visit, slug: @post2.slug, at: 30.minutes.ago)

    results = PostMetricsSync.new.sync_all

    @post1.reload
    @post2.reload
    assert_equal 2, @post1.view_count
    assert_equal 2, @post1.view_count_7d
    assert_equal 1, @post2.view_count
    assert_not_nil @post1.view_count_synced_at
    assert results[:success] >= 2
    assert_equal 0, results[:failed]
  end

  test "sync_all preserves existing counts when Ahoy has no data for a slug" do
    @post2.update!(view_count: 500, view_count_7d: 42, median_time_on_page: 120.5)

    visit = create_visit
    create_pageview(visit: visit, slug: @post1.slug, at: 1.hour.ago)

    PostMetricsSync.new.sync_all

    @post1.reload
    @post2.reload
    assert_equal 1, @post1.view_count
    assert_equal 500, @post2.view_count
    assert_equal 42, @post2.view_count_7d
    assert_in_delta 120.5, @post2.median_time_on_page, 0.1
    assert_not_nil @post2.view_count_synced_at
  end

  test "sync_all reports empty when no pageviews exist at all" do
    @post1.update!(view_count: 100, view_count_7d: 10)

    results = PostMetricsSync.new.sync_all

    @post1.reload
    assert_equal 0, results[:success]
    assert_equal 100, @post1.view_count
    assert results[:errors].any? { |e| e[:error]&.include?("No Ahoy pageviews") }
  end

  test "sync_all computes median time-on-page from consecutive pageviews in a visit" do
    visit = create_visit
    # Three pageviews — gaps of 60s and 120s between them; last has no next pageview.
    start = 1.hour.ago
    create_pageview(visit: visit, slug: @post1.slug, at: start)
    create_pageview(visit: visit, slug: @post1.slug, at: start + 60.seconds)
    create_pageview(visit: visit, slug: @post1.slug, at: start + 180.seconds)

    PostMetricsSync.new.sync_all

    @post1.reload
    # gaps are 60s and 120s — median is 90s
    assert_in_delta 90.0, @post1.median_time_on_page, 1.0
    assert_in_delta 90.0, @post1.median_time_on_page_7d, 1.0
  end

  test "sync_all clamps absurd time gaps and drops instant bounces" do
    visit = create_visit
    start = 30.minutes.ago
    # 0s gap (instant reload — dropped), 10s gap (kept), 10_000s gap (dropped).
    create_pageview(visit: visit, slug: @post1.slug, at: start)
    create_pageview(visit: visit, slug: @post1.slug, at: start)
    create_pageview(visit: visit, slug: @post1.slug, at: start + 10.seconds)
    create_pageview(visit: visit, slug: @post1.slug, at: start + 10.seconds + 10_000.seconds)

    PostMetricsSync.new.sync_all

    @post1.reload
    # Only the 10s gap survives the [1, 1800] clamp.
    assert_in_delta 10.0, @post1.median_time_on_page, 1.0
  end

  test "sync_all ignores events without a slug property" do
    visit = create_visit
    create_pageview(visit: visit, slug: @post1.slug, at: 1.hour.ago)
    Ahoy::Event.create!(
      visit_id: visit.id,
      name: "some_other_event",
      properties: { foo: "bar" },
      time: 1.hour.ago
    )

    results = PostMetricsSync.new.sync_all

    @post1.reload
    assert_equal 1, @post1.view_count
    assert results[:success] >= 1
  end

  test "sync_all invalidates homepage cache" do
    with_caching do
      visit = create_visit
      create_pageview(visit: visit, slug: @post1.slug, at: 1.hour.ago)

      Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), "cached")
      assert_equal "cached", Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList))

      PostMetricsSync.new.sync_all

      assert_nil Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList))
    end
  end

  private

  def create_visit
    Ahoy::Visit.create!(
      visit_token: SecureRandom.uuid,
      visitor_token: SecureRandom.uuid,
      started_at: 2.hours.ago,
      newsroom_id: @newsroom&.id
    )
  end

  def create_pageview(visit:, slug:, at:)
    Ahoy::Event.create!(
      visit_id: visit.id,
      name: "$pageview",
      properties: { slug: slug },
      time: at,
      newsroom_id: visit.newsroom_id
    )
  end
end
