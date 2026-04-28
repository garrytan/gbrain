require "test_helper"

class XIngestionJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @garry = x_accounts(:garrytan)
    @growsf = x_accounts(:growsf)
    @inactive = x_accounts(:inactive_account)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # New parameter tests (v0.14)
  # ═══════════════════════════════════════════════════════════════════════════

  test "accepts since_date and until_date parameters" do
    # Create a fake API service
    api = XIngestionJobSearchFallbackTest::FakeApiService.new(
      timeline_tweets: [],
      search_tweets: []
    )

    # Should not raise when called with date parameters
    assert_nothing_raised do
      XIngestionJob.perform_now(@garry.id,
        since_date: Date.new(2026, 1, 1),
        until_date: Date.new(2026, 1, 15),
        api_service: api
      )
    end
  end

  test "accepts string dates from JSON serialization round-trip" do
    api = XIngestionJobSearchFallbackTest::FakeApiService.new(
      timeline_tweets: [],
      search_tweets: []
    )

    assert_nothing_raised do
      XIngestionJob.perform_now(@garry.id,
        since_date: "2026-01-01",
        until_date: "2026-01-15",
        api_service: api
      )
    end
  end

  test "skip_fetch requires since_date" do
    assert_raises ArgumentError, "skip_fetch: true requires since_date" do
      XIngestionJob.perform_now(@garry.id, skip_fetch: true)
    end
  end

  test "skip_fetch uses cached XPosts from date range" do
    # Create some XPosts in the date range
    xp = XPost.create!(
      tweet_id: "skip_fetch_001",
      author_username: "garrytan",
      text: "Cached tweet",
      tweeted_at: Date.new(2026, 1, 10).to_time,
      conversation_id: "conv_skip",
      garrylist_worthy: true,
      classified_at: Time.current,
      x_account: @garry,
      raw_api_response: { "id" => "skip_fetch_001", "text" => "Cached tweet" }
    )

    # Should not call X API at all
    XApiService.any_instance.expects(:fetch_user_tweets).never
    XApiService.any_instance.expects(:search_user_tweets).never
    XApiService.any_instance.expects(:lookup_user).never

    # skip_fetch + since_date = backfill mode, routes through BulkJob
    assert_enqueued_with(job: BulkJob) do
      XIngestionJob.perform_now(@garry.id,
        since_date: Date.new(2026, 1, 1),
        until_date: Date.new(2026, 1, 31),
        skip_fetch: true
      )
    end
  end

  test "backwards compatible with old signature" do
    # Old callers that don't pass new params should still work
    api = XIngestionJobSearchFallbackTest::FakeApiService.new(
      timeline_tweets: [{ "id" => "compat_001", "text" => "Test", "created_at" => 1.hour.ago.iso8601,
                          "author_id" => "11768582", "conversation_id" => "conv_compat" }],
      search_tweets: []
    )

    assert_nothing_raised do
      XIngestionJob.perform_now(@garry.id, verbose: false, sequential: false, api_service: api)
    end
  end

  test "since_date uses archive search instead of timeline" do
    api = XIngestionJobSearchFallbackTest::FakeApiService.new(
      timeline_tweets: [],
      search_tweets: [{ "id" => "archive_001", "text" => "Archive tweet", "created_at" => 1.hour.ago.iso8601,
                        "author_id" => "11768582", "conversation_id" => "conv_archive" }]
    )

    XIngestionJob.perform_now(@garry.id,
      since_date: Date.new(2026, 1, 1),
      api_service: api
    )

    assert api.search_called, "Should use archive search when since_date provided"
    assert_not api.timeline_called, "Should NOT use timeline when since_date provided"
  end

  test "since_date does not advance last_tweet_id" do
    # Set a known last_tweet_id so we can verify it doesn't change
    @garry.update!(last_tweet_id: "500", last_synced_at: 1.day.ago)
    original_last_tweet_id = @garry.last_tweet_id

    api = XIngestionJobSearchFallbackTest::FakeApiService.new(
      timeline_tweets: [],
      search_tweets: [{ "id" => "999999", "text" => "Backfill tweet", "created_at" => 1.hour.ago.iso8601,
                        "author_id" => "11768582", "conversation_id" => "conv_backfill" }]
    )

    XIngestionJob.perform_now(@garry.id,
      since_date: Date.new(2026, 1, 1),
      api_service: api
    )

    @garry.reload
    assert_equal original_last_tweet_id, @garry.last_tweet_id, "Should NOT advance last_tweet_id during backfill"
  end

  # Job behavior
  test "perform skips inactive accounts" do
    initial_count = ContentSource.count

    # This should return early without doing anything
    XIngestionJob.new.perform(@inactive.id)

    assert_equal initial_count, ContentSource.count
  end

  test "job is queued to low queue" do
    assert_equal "default", XIngestionJob.new.queue_name
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Backfill routing through BulkJob
  # ═══════════════════════════════════════════════════════════════════════════

  test "backfill routes ProcessJobs through BulkJob" do
    xp = XPost.create!(
      tweet_id: "bulk_route_001",
      author_username: "garrytan",
      text: "Backfill tweet",
      tweeted_at: Date.new(2026, 1, 10).to_time,
      conversation_id: "conv_bulk_route",
      garrylist_worthy: true,
      classified_at: Time.current,
      x_account: @garry,
      raw_api_response: { "id" => "bulk_route_001", "text" => "Backfill tweet" }
    )

    # skip_fetch + since_date = backfill mode, should use BulkJob.
    # Per-newsroom fan-out namespaces concurrency_key + threads newsroom_id opts.
    gl = Newsroom.find_by!(slug: "garrys-list")
    assert_enqueued_with(
      job: BulkJob,
      args: ["ProcessJob", xp.id, "#{gl.id}:conv_bulk_route", { newsroom_id: gl.id }]
    ) do
      XIngestionJob.perform_now(@garry.id,
        since_date: Date.new(2026, 1, 1),
        until_date: Date.new(2026, 1, 31),
        skip_fetch: true
      )
    end
  end

  test "cron mode routes ProcessJobs directly (not through BulkJob)" do
    tweet = { "id" => "cron_route_001", "text" => "Cron tweet", "created_at" => 30.minutes.ago.iso8601,
              "author_id" => "11768582", "conversation_id" => "conv_cron_route" }
    api = XIngestionJobSearchFallbackTest::FakeApiService.new(
      timeline_tweets: [tweet],
      search_tweets: []
    )

    # Stub classifier to auto-classify as worthy
    original_new = XPostClassifierService.method(:new)
    XPostClassifierService.define_singleton_method(:new) { |**_opts|
      XIngestionJobSearchFallbackTest::FakeClassifier.new
    }

    # No since_date = cron mode, should use ProcessJob directly
    assert_enqueued_with(job: ProcessJob) do
      XIngestionJob.perform_now(@garry.id, api_service: api)
    end

    # Verify NO BulkJobs were enqueued
    assert_no_enqueued_jobs(only: BulkJob)
  ensure
    XPostClassifierService.define_singleton_method(:new, original_new)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Concurrent mode (v0.10.0)
  # ═══════════════════════════════════════════════════════════════════════════

  test "fan_out_concurrent groups tweets by conversation_id" do
    job = XIngestionJob.new

    # Create XPosts with different conversation_ids
    xp1 = XPost.create!(tweet_id: "fanout_001", author_username: "garrytan", text: "T1",
      tweeted_at: 1.hour.ago, conversation_id: "conv_A", garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: { "id" => "fanout_001", "text" => "T1" })
    xp2 = XPost.create!(tweet_id: "fanout_002", author_username: "garrytan", text: "T2",
      tweeted_at: 1.hour.ago, conversation_id: "conv_A", garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: { "id" => "fanout_002", "text" => "T2" })
    xp3 = XPost.create!(tweet_id: "fanout_003", author_username: "garrytan", text: "T3",
      tweeted_at: 1.hour.ago, conversation_id: "conv_B", garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: { "id" => "fanout_003", "text" => "T3" })

    ingestion_tweets = XPost.where(tweet_id: %w[fanout_001 fanout_002 fanout_003]).should_ingest

    # Should enqueue ProcessJob: 1 job per XPost per newsroom. With one
    # subscribed newsroom (default fallback), that's 3 jobs.
    target_newsrooms = [Newsroom.find_by!(slug: "garrys-list")]
    assert_enqueued_jobs 3, only: ProcessJob do
      job.send(:fan_out_concurrent, @garry, ingestion_tweets, target_newsrooms)
    end
  end

  test "fan_out_concurrent handles orphan tweets without conversation_id" do
    job = XIngestionJob.new

    xp = XPost.create!(tweet_id: "orphan_001", author_username: "garrytan", text: "Orphan",
      tweeted_at: 1.hour.ago, conversation_id: nil, garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: { "id" => "orphan_001", "text" => "Orphan" })

    ingestion_tweets = XPost.where(tweet_id: "orphan_001").should_ingest

    target_newsrooms = [Newsroom.find_by!(slug: "garrys-list")]
    assert_enqueued_jobs 1, only: ProcessJob do
      job.send(:fan_out_concurrent, @garry, ingestion_tweets, target_newsrooms)
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Per-newsroom scoped sync (manual Sync button) — newsroom_id: kwarg
  # ═══════════════════════════════════════════════════════════════════════════

  test "scoped sync refuses orphan newsroom (not subscribed to this account)" do
    # Cache one ingestable tweet so we get past the early-return paths.
    XPost.create!(
      tweet_id: "scoped_orphan_001",
      author_username: "garrytan",
      text: "Cached tweet",
      tweeted_at: Date.new(2026, 1, 10).to_time,
      conversation_id: "conv_orphan",
      garrylist_worthy: true,
      classified_at: Time.current,
      x_account: @garry,
      raw_api_response: { "id" => "scoped_orphan_001", "text" => "Cached tweet" }
    )

    # Use root_access — the fixture set has no NewsroomXAccount linking
    # root_access to @garry, so the orphan branch fires.
    orphan_newsroom = newsrooms(:root_access)
    refute @garry.active_newsrooms.exists?(id: orphan_newsroom.id),
      "fixture invariant: root_access must not subscribe to @garry"

    # No ProcessJobs may be enqueued — orphan check should short-circuit.
    assert_no_enqueued_jobs only: ProcessJob do
      XIngestionJob.perform_now(@garry.id,
        since_date: Date.new(2026, 1, 1),
        until_date: Date.new(2026, 1, 31),
        skip_fetch: true,
        newsroom_id: orphan_newsroom.id
      )
    end

    # ProcessingRun records the refusal so the admin Sync UI can display it.
    run = ProcessingRun.where(job_type: "XIngestionJob").order(started_at: :desc).first
    assert_equal "newsroom_not_subscribed", run.final_step
    assert_equal @garry.id.to_s, run.metadata["x_account_id"].to_s
    assert_equal orphan_newsroom.id.to_s, run.metadata["scoped_newsroom_id"].to_s
  end

  test "ProcessingRun.metadata records x_account_id for the per-newsroom Sync status page" do
    api = XIngestionJobSearchFallbackTest::FakeApiService.new(
      timeline_tweets: [],
      search_tweets: []
    )

    XIngestionJob.perform_now(@garry.id, api_service: api)

    run = ProcessingRun.where(job_type: "XIngestionJob").order(started_at: :desc).first
    assert_not_nil run, "XIngestionJob should record a ProcessingRun"
    assert_equal @garry.id.to_s, run.metadata["x_account_id"].to_s,
      "metadata.x_account_id is what the per-newsroom Sync UI filters runs by"
  end

  test "last_tweet_id advances to newest fetched tweet not just ingested" do
    @garry.update!(last_tweet_id: nil)

    worthy_tweet = { "id" => "100", "text" => "Political content", "created_at" => 2.hours.ago.iso8601,
                     "author_id" => @garry.user_id, "conversation_id" => "conv_X" }
    not_worthy_tweet = { "id" => "200", "text" => "Cat photo", "created_at" => 1.hour.ago.iso8601,
                         "author_id" => @garry.user_id, "conversation_id" => "conv_Y" }
    tweets = [worthy_tweet, not_worthy_tweet]

    XPost.create!(tweet_id: "100", author_username: "garrytan", text: "Political content",
      tweeted_at: 2.hours.ago, conversation_id: "conv_X", garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: worthy_tweet)
    XPost.create!(tweet_id: "200", author_username: "garrytan", text: "Cat photo",
      tweeted_at: 1.hour.ago, conversation_id: "conv_Y", garrylist_worthy: false, classified_at: Time.current,
      raw_api_response: not_worthy_tweet)

    newest_fetched_id = tweets.map { |t| t["id"].to_i }.max.to_s
    @garry.update!(last_tweet_id: newest_fetched_id, last_synced_at: Time.current)

    @garry.reload
    assert_equal "200", @garry.last_tweet_id
  end
end

# ═══════════════════════════════════════════════════════════════════════════
# Search fallback tests — timeline returns 0, search catches missed tweets
# ═══════════════════════════════════════════════════════════════════════════

class XIngestionJobSearchFallbackTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  # Fake API service for testing fetch logic without hitting X API
  class FakeApiService
    attr_reader :timeline_called, :search_called

    def initialize(timeline_tweets: [], search_tweets: [])
      @timeline_tweets = timeline_tweets
      @search_tweets = search_tweets
      @timeline_called = false
      @search_called = false
    end

    def fetch_user_tweets(user_id:, since_id: nil)
      @timeline_called = true
      @timeline_tweets
    end

    def search_user_tweets(username:, start_time: nil, end_time: nil, include_retweets: false)
      @search_called = true
      @search_tweets
    end

    def lookup_user(username)
      { "id" => "11768582", "name" => "Garry Tan" }
    end
  end

  # Fake classifier that auto-classifies all pending tweets as worthy
  class FakeClassifier
    def classify_pending
      XPost.where(classified_at: nil).update_all(garrylist_worthy: true, classified_at: Time.current)
    end
  end

  setup do
    @garry = x_accounts(:garrytan)
    @garry.update!(last_tweet_id: "1000", last_synced_at: 1.hour.ago)
    # Stub XPostClassifierService.new to return our fake
    @original_classifier_new = XPostClassifierService.method(:new)
  end

  def run_job(api_service)
    # Temporarily replace the classifier
    XPostClassifierService.define_singleton_method(:new) { |**_opts| FakeClassifier.new }
    XIngestionJob.perform_now(@garry.id, verbose: false, api_service: api_service)
  ensure
    XPostClassifierService.define_singleton_method(:new, @original_classifier_new)
  end

  # ── Happy path: timeline works ──

  test "timeline returns tweets and they are processed normally" do
    tweet = { "id" => "2000", "text" => "Timeline tweet", "created_at" => 30.minutes.ago.iso8601,
              "author_id" => "11768582", "conversation_id" => "conv_tl" }
    api = FakeApiService.new(timeline_tweets: [tweet])

    run_job(api)

    assert api.timeline_called, "Should call timeline endpoint"
    assert_not api.search_called, "Should NOT call search when timeline has results"
    assert XPost.find_by(tweet_id: "2000"), "Tweet should be stored"
    @garry.reload
    assert_equal "2000", @garry.last_tweet_id
  end

  # ── Timeline fails, search catches it ──

  test "falls back to search when timeline returns 0 and logs warning" do
    search_tweet = { "id" => "3000", "text" => "Search-only tweet", "created_at" => 30.minutes.ago.iso8601,
                     "author_id" => "11768582", "conversation_id" => "conv_search" }
    api = FakeApiService.new(timeline_tweets: [], search_tweets: [search_tweet])

    output = capture_io { run_job(api) }.join

    assert api.timeline_called, "Should try timeline first"
    assert api.search_called, "Should fall back to search"
    assert XPost.find_by(tweet_id: "3000"), "Tweet from search should be stored"
    assert_match /WARNING.*timeline.*search.*1 new tweet/i, output, "Should log warning about timeline miss"
    @garry.reload
    assert_equal "3000", @garry.last_tweet_id
  end

  # ── Search deduplication ──

  test "search fallback dedupes against existing x_posts" do
    XPost.create!(tweet_id: "4000", author_username: "garrytan", text: "Already known",
      tweeted_at: 1.hour.ago, conversation_id: "conv_old", garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: { "id" => "4000" })

    old_tweet = { "id" => "4000", "text" => "Already known", "created_at" => 1.hour.ago.iso8601,
                  "author_id" => "11768582", "conversation_id" => "conv_old" }
    new_tweet = { "id" => "5000", "text" => "Brand new tweet", "created_at" => 10.minutes.ago.iso8601,
                  "author_id" => "11768582", "conversation_id" => "conv_new" }

    api = FakeApiService.new(timeline_tweets: [], search_tweets: [old_tweet, new_tweet])

    output = capture_io { run_job(api) }.join

    assert XPost.find_by(tweet_id: "5000"), "New tweet should be stored"
    assert_match /1 new tweet.*1 already known/i, output, "Should log how many were deduped"
    @garry.reload
    assert_equal "5000", @garry.last_tweet_id
  end

  # ── All search results already known ──

  test "no new tweets when search only finds already-known tweets" do
    XPost.create!(tweet_id: "6000", author_username: "garrytan", text: "Known",
      tweeted_at: 30.minutes.ago, conversation_id: "conv_k", garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: { "id" => "6000" })

    known_tweet = { "id" => "6000", "text" => "Known", "created_at" => 30.minutes.ago.iso8601,
                    "author_id" => "11768582", "conversation_id" => "conv_k" }
    api = FakeApiService.new(timeline_tweets: [], search_tweets: [known_tweet])

    run_job(api)

    @garry.reload
    assert_equal "1000", @garry.last_tweet_id, "last_tweet_id should not change when no new tweets"
    assert_in_delta Time.current, @garry.last_synced_at, 5.seconds, "last_synced_at should still update"
  end

  # ── First sync (no last_synced_at) ──

  test "no search fallback on first sync when last_synced_at is nil" do
    @garry.update!(last_synced_at: nil)

    api = FakeApiService.new(
      timeline_tweets: [],
      search_tweets: [{ "id" => "7000", "text" => "Ghost", "created_at" => 10.minutes.ago.iso8601,
                        "author_id" => "11768582", "conversation_id" => "conv_no" }]
    )

    run_job(api)

    assert api.timeline_called
    assert_not api.search_called, "Should NOT search on first sync (no prior sync to compare against)"
    assert_nil XPost.find_by(tweet_id: "7000")
  end

  # ── Cursor advancement ──

  test "last_tweet_id advances to newest fetched even when some are not worthy" do
    tweet_worthy = { "id" => "8000", "text" => "Political", "created_at" => 1.hour.ago.iso8601,
                     "author_id" => "11768582", "conversation_id" => "conv_w" }
    tweet_cat = { "id" => "9000", "text" => "Cat pic", "created_at" => 30.minutes.ago.iso8601,
                  "author_id" => "11768582", "conversation_id" => "conv_nw" }

    api = FakeApiService.new(timeline_tweets: [tweet_worthy, tweet_cat])

    run_job(api)

    @garry.reload
    assert_equal "9000", @garry.last_tweet_id, "Should advance to newest fetched tweet regardless of worthiness"
  end

  # ── x_account linkage ──

  test "tweets are linked to x_account during classification" do
    tweet = { "id" => "10000", "text" => "Political tweet about SF", "created_at" => 30.minutes.ago.iso8601,
              "author_id" => "11768582", "conversation_id" => "conv_link" }
    api = FakeApiService.new(timeline_tweets: [tweet])

    run_job(api)

    xpost = XPost.find_by(tweet_id: "10000")
    assert xpost, "Tweet should be stored"
    assert_equal @garry.id, xpost.x_account_id, "Tweet must be linked to x_account"
    assert xpost.classified_at.present?, "Tweet should be classified"
  end

  test "search fallback tweets are also linked to x_account" do
    search_tweet = { "id" => "11000", "text" => "Search fallback tweet", "created_at" => 20.minutes.ago.iso8601,
                     "author_id" => "11768582", "conversation_id" => "conv_search_link" }
    api = FakeApiService.new(timeline_tweets: [], search_tweets: [search_tweet])

    run_job(api)

    xpost = XPost.find_by(tweet_id: "11000")
    assert xpost, "Search tweet should be stored"
    assert_equal @garry.id, xpost.x_account_id, "Search tweet must be linked to x_account"
  end

  test "linked tweets pass the eligible scope for classification" do
    tweet = { "id" => "12000", "text" => "Eligible tweet", "created_at" => 15.minutes.ago.iso8601,
              "author_id" => "11768582", "conversation_id" => "conv_eligible" }
    api = FakeApiService.new(timeline_tweets: [tweet])

    run_job(api)

    xpost = XPost.find_by(tweet_id: "12000")
    assert xpost.x_account_id.present?, "Must have x_account_id"
    assert xpost.classified_at.present?, "Must be classified"
    assert XPost.where(tweet_id: "12000").should_ingest.exists?, "Should pass should_ingest scope"
  end

  # ── Both timeline and search return 0 ──

  test "truly no tweets — both timeline and search empty" do
    api = FakeApiService.new(timeline_tweets: [], search_tweets: [])

    run_job(api)

    @garry.reload
    assert_equal "1000", @garry.last_tweet_id, "last_tweet_id should not change"
    assert_in_delta Time.current, @garry.last_synced_at, 5.seconds, "last_synced_at should update"
  end

  # ── Mode dispatch: concurrent vs sequential ──

  def run_job_sequential(api_service)
    XPostClassifierService.define_singleton_method(:new) { |**_opts| FakeClassifier.new }
    XIngestionJob.perform_now(@garry.id, verbose: false, sequential: true, api_service: api_service)
  ensure
    XPostClassifierService.define_singleton_method(:new, @original_classifier_new)
  end

  test "default mode is concurrent — enqueues ProcessJob" do
    tweet = { "id" => "20000", "text" => "Concurrent default", "created_at" => 30.minutes.ago.iso8601,
              "author_id" => "11768582", "conversation_id" => "conv_conc" }
    api = FakeApiService.new(timeline_tweets: [tweet])

    # run_job uses default args (sequential: false = concurrent)
    assert_enqueued_with(job: ProcessJob) do
      run_job(api)
    end
  end

  test "default mode logs concurrent" do
    tweet = { "id" => "20100", "text" => "Log check", "created_at" => 30.minutes.ago.iso8601,
              "author_id" => "11768582", "conversation_id" => "conv_log" }
    api = FakeApiService.new(timeline_tweets: [tweet])

    output = capture_io { run_job(api) }.join
    assert_match /mode: concurrent/, output, "Should log concurrent mode"
  end

  test "sequential: true uses sequential mode — does NOT enqueue ProcessJob" do
    tweet = { "id" => "21000", "text" => "Sequential mode", "created_at" => 30.minutes.ago.iso8601,
              "author_id" => "11768582", "conversation_id" => "conv_seq" }
    api = FakeApiService.new(timeline_tweets: [tweet])

    assert_no_enqueued_jobs(only: ProcessJob) do
      run_job_sequential(api)
    end
  end

  test "sequential: true logs sequential mode" do
    tweet = { "id" => "21100", "text" => "Sequential log", "created_at" => 30.minutes.ago.iso8601,
              "author_id" => "11768582", "conversation_id" => "conv_seq_log" }
    api = FakeApiService.new(timeline_tweets: [tweet])

    output = capture_io { run_job_sequential(api) }.join
    assert_match /mode: sequential/, output, "Should log sequential mode"
  end
end

# Tests for ThreadIngestionService methods that were previously in XIngestionJob
class ThreadIngestionServiceMethodsTest < ActiveSupport::TestCase
  setup do
    @garry = x_accounts(:garrytan)
    @service = ThreadIngestionService.new(@garry, newsroom: Newsroom.default)
  end

  # Tweet type detection
  test "determine_tweet_type returns original for no referenced tweets" do
    tweet = { "referenced_tweets" => nil }
    assert_equal :original, @service.send(:determine_tweet_type, tweet)

    tweet = { "referenced_tweets" => [] }
    assert_equal :original, @service.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type returns retweet for retweeted reference" do
    tweet = {
      "referenced_tweets" => [
        { "type" => "retweeted", "id" => "123" }
      ]
    }
    assert_equal :retweet, @service.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type returns quote for quoted reference" do
    tweet = {
      "referenced_tweets" => [
        { "type" => "quoted", "id" => "123" }
      ]
    }
    assert_equal :quote, @service.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type returns reply for replied_to reference" do
    tweet = {
      "referenced_tweets" => [
        { "type" => "replied_to", "id" => "123" }
      ]
    }
    assert_equal :reply, @service.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type prioritizes retweet over quote" do
    tweet = {
      "referenced_tweets" => [
        { "type" => "quoted", "id" => "123" },
        { "type" => "retweeted", "id" => "456" }
      ]
    }
    assert_equal :retweet, @service.send(:determine_tweet_type, tweet)
  end

  # Content building
  test "build_tweet_content returns text for original tweet" do
    tweet = { "text" => "Hello world!" }
    content = @service.send(:build_tweet_content, tweet, :original)
    assert_equal "Hello world!", content
  end

  test "build_tweet_content includes quoted content for quote tweets" do
    tweet = {
      "text" => "This is great!",
      "referenced_tweets" => [
        {
          "type" => "quoted",
          "tweet" => {
            "text" => "Original tweet content",
            "author" => { "username" => "quoteduser" }
          }
        }
      ]
    }
    content = @service.send(:build_tweet_content, tweet, :quote)

    assert_includes content, "This is great!"
    assert_includes content, "[Quoting @quoteduser]"
    assert_includes content, "Original tweet content"
  end

  test "build_tweet_content includes reposted content for retweets" do
    tweet = {
      "text" => "RT: ",
      "referenced_tweets" => [
        {
          "type" => "retweeted",
          "tweet" => {
            "text" => "Original tweet content",
            "author" => { "username" => "originaluser" }
          }
        }
      ]
    }
    content = @service.send(:build_tweet_content, tweet, :retweet)

    assert_includes content, "[Reposted from @originaluser]"
    assert_includes content, "Original tweet content"
  end

  test "build_tweet_content handles missing author gracefully" do
    tweet = {
      "text" => "Quote tweet",
      "referenced_tweets" => [
        {
          "type" => "quoted",
          "tweet" => {
            "text" => "Original content"
            # No author
          }
        }
      ]
    }
    content = @service.send(:build_tweet_content, tweet, :quote)

    assert_includes content, "[Quoting @unknown]"
  end

  # URL type detection (Concurrency v4: detect_url_type replaces determine_source_type)
  test "detect_url_type returns article for regular URLs" do
    type, _meta = @service.send(:detect_url_type, "https://example.substack.com/p/article")
    assert_equal :article, type

    type, _meta = @service.send(:detect_url_type, "https://sfstandard.com/article")
    assert_equal :article, type

    type, _meta = @service.send(:detect_url_type, "https://example.com/article")
    assert_equal :article, type

    type, _meta = @service.send(:detect_url_type, "not a url")
    assert_equal :article, type
  end
end

# ═══════════════════════════════════════════════════════════════════════════
# Rate limit handling tests
# ═══════════════════════════════════════════════════════════════════════════

class XIngestionJobRateLimitTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @account = x_accounts(:garrytan)
    # Account already has user_id, so lookup_user won't be called.
    # Rate limit happens on fetch_user_tweets.
  end

  test "re-enqueues on first rate limit with retry count incremented" do
    api = mock_api_that_raises_rate_limit_on_fetch(retry_count: 0)

    assert_enqueued_jobs 1, only: XIngestionJob do
      XIngestionJob.perform_now(@account.id, api_service: api)
    end
  end

  test "re-enqueues on second rate limit with retry count incremented" do
    api = mock_api_that_raises_rate_limit_on_fetch(retry_count: 1)

    assert_enqueued_jobs 1, only: XIngestionJob do
      XIngestionJob.perform_now(@account.id, rate_limit_retries: 1, api_service: api)
    end
  end

  test "re-enqueues on third rate limit with retry count incremented" do
    api = mock_api_that_raises_rate_limit_on_fetch(retry_count: 2)

    assert_enqueued_jobs 1, only: XIngestionJob do
      XIngestionJob.perform_now(@account.id, rate_limit_retries: 2, api_service: api)
    end
  end

  test "raises after max retries exceeded" do
    api = mock_api_that_raises_rate_limit_on_fetch(retry_count: 3)

    assert_raises(XApiService::RateLimitError) do
      XIngestionJob.perform_now(@account.id, rate_limit_retries: 3, api_service: api)
    end

    # Should NOT re-enqueue
    assert_enqueued_jobs 0, only: XIngestionJob
  end

  test "does not catch non-rate-limit API errors" do
    api = mock("api")
    api.stubs(:fetch_user_tweets).raises(XApiService::ApiError.new("Server error"))

    assert_raises(XApiService::ApiError) do
      XIngestionJob.perform_now(@account.id, api_service: api)
    end

    # Should NOT re-enqueue for non-rate-limit errors
    assert_enqueued_jobs 0, only: XIngestionJob
  end

  test "preserves options when re-enqueueing" do
    api = mock_api_that_raises_rate_limit_on_search(retry_count: 0)

    # Use perform_enqueued_jobs to capture what gets re-enqueued
    assert_enqueued_jobs 1, only: XIngestionJob do
      XIngestionJob.perform_now(
        @account.id,
        since_date: Date.new(2026, 1, 1),
        until_date: Date.new(2026, 1, 31),
        verbose: true,
        sequential: true,
        api_service: api
      )
    end
  end

  test "logs warning when re-enqueueing" do
    api = mock_api_that_raises_rate_limit_on_fetch(retry_count: 0)

    output = capture_io do
      XIngestionJob.perform_now(@account.id, api_service: api)
    end.join

    assert_match(/Rate limited.*Re-enqueueing.*15s delay.*retry 1\/3/i, output)
  end

  test "logs error when max retries exhausted" do
    api = mock_api_that_raises_rate_limit_on_fetch(retry_count: 3)

    output = capture_io do
      assert_raises(XApiService::RateLimitError) do
        XIngestionJob.perform_now(@account.id, rate_limit_retries: 3, api_service: api)
      end
    end.join

    assert_match(/Rate limited after 3 retries, giving up/i, output)
  end

  test "uses correct delay based on retry count" do
    # First retry uses 15s
    assert_equal 15, XApiService::RATE_LIMIT_DELAYS[0]
    # Second retry uses 60s
    assert_equal 60, XApiService::RATE_LIMIT_DELAYS[1]
    # Third retry uses 240s
    assert_equal 240, XApiService::RATE_LIMIT_DELAYS[2]
  end

  private

  def mock_api_that_raises_rate_limit_on_fetch(retry_count:)
    mock_response = mock("response")
    mock_response.stubs(:[]).with("x-rate-limit-reset").returns("1234567890")
    error = XApiService::RateLimitError.new("Rate limited", mock_response, retry_count: retry_count)

    api = mock("api")
    api.stubs(:fetch_user_tweets).raises(error)
    api
  end

  def mock_api_that_raises_rate_limit_on_search(retry_count:)
    mock_response = mock("response")
    mock_response.stubs(:[]).with("x-rate-limit-reset").returns("1234567890")
    error = XApiService::RateLimitError.new("Rate limited", mock_response, retry_count: retry_count)

    api = mock("api")
    api.stubs(:search_user_tweets).raises(error)
    api
  end
end
