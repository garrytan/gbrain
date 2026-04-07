require "test_helper"

class Admin::StoryFinderControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @channel = channels(:housing)
    @channel2 = channels(:public_safety)
    sign_in_as @admin
  end

  # ═══════════════════════════════════════════════════════════════
  # Index
  # ═══════════════════════════════════════════════════════════════

  test "index renders with no scans" do
    get admin_story_finder_path
    assert_response :success
    assert_match "Story Finder", response.body
    assert_match "No scan results yet", response.body
  end

  test "index loads clusters across all channels" do
    scan = create_cron_scan_with_clusters
    get admin_story_finder_path
    assert_response :success
    assert_match "Housing Boom", response.body
    assert_match "Crime Drop", response.body
  end

  test "index only shows cron scans (channel_id nil)" do
    # Create a cron scan and a per-channel admin scan
    cron_scan = create_cron_scan_with_clusters
    channel_scan = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current, channel: @channel)
    article = channel_scan.news_scan_articles.create!(channel: @channel, url: "https://example.com/channel-only", title: "Channel Only")
    channel_scan.news_scan_clusters.create!(
      channel: @channel, headline: "Channel-Only Cluster", worthiness_score: 70,
      article_ids: [article.id], why_interesting: "Only in channel scan"
    )
    channel_scan.update!(article_count: 1, cluster_count: 1)

    get admin_story_finder_path
    assert_response :success
    # Cron scan clusters should show
    assert_match "Housing Boom", response.body
    # Per-channel scan's cluster should NOT show (it's selected via cron scan)
    assert_no_match "Channel-Only Cluster", response.body
  end

  test "channel filter shows only that channels clusters" do
    create_cron_scan_with_clusters
    get admin_story_finder_path(channel_id: @channel.id)
    assert_response :success
    assert_match "Housing Boom", response.body
    assert_no_match "Crime Drop", response.body
  end

  test "invalid channel_id filter is ignored gracefully" do
    create_cron_scan_with_clusters
    get admin_story_finder_path(channel_id: 999999)
    assert_response :success
    # All clusters should show (filter ignored)
    assert_match "Housing Boom", response.body
    assert_match "Crime Drop", response.body
  end

  test "scan_id selects specific scan" do
    old_scan = create_cron_scan("Old Story", @channel, worthiness: 60)
    new_scan = create_cron_scan("New Story", @channel, worthiness: 90)

    get admin_story_finder_path(scan_id: old_scan.id)
    assert_response :success
    assert_match "Old Story", response.body
    assert_no_match "New Story", response.body
  end

  test "invalid scan_id falls back to latest" do
    create_cron_scan("Latest Story", @channel, worthiness: 80)

    get admin_story_finder_path(scan_id: 999999)
    assert_response :success
    assert_match "Latest Story", response.body
  end

  test "new/developing badges compare day-over-day" do
    # Create previous scan on a DIFFERENT day (not just hours ago)
    prev_scan = NewsScan.create!(status: "complete", started_at: 1.day.ago, completed_at: 1.day.ago, channel_id: nil)
    prev_scan.update_columns(created_at: 1.day.ago)
    prev_article = prev_scan.news_scan_articles.create!(channel: @channel, url: "https://example.com/old", title: "Old")
    prev_scan.news_scan_clusters.create!(
      channel: @channel, headline: "Previous Cluster", worthiness_score: 70,
      article_ids: [prev_article.id], why_interesting: "Previous"
    )
    prev_scan.update!(article_count: 1, cluster_count: 1)

    # Create current scan (today) with overlapping article (developing) and new article
    curr_scan = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current, channel_id: nil)
    # Reuse the same article ID for "developing"
    curr_scan.news_scan_clusters.create!(
      channel: @channel, headline: "Developing Story", worthiness_score: 80,
      article_ids: [prev_article.id], why_interesting: "Developing"
    )
    new_article = curr_scan.news_scan_articles.create!(channel: @channel, url: "https://example.com/brand-new", title: "Brand New")
    curr_scan.news_scan_clusters.create!(
      channel: @channel, headline: "Brand New Story", worthiness_score: 85,
      article_ids: [new_article.id], why_interesting: "Completely new"
    )
    curr_scan.update!(article_count: 2, cluster_count: 2)

    get admin_story_finder_path
    assert_response :success
    assert_match "developing-badge", response.body
    assert_match "new-badge", response.body
  end

  test "day-grouped pills show one pill per day" do
    # Create 2 scans today and 1 yesterday — should show 2 day pills, not 3.
    # Pin to noon to avoid midnight-crossing in CI (UTC) or local (PDT).
    noon_today = Time.current.beginning_of_day + 12.hours
    old_today = create_cron_scan("Today Story 1", @channel, worthiness: 60)
    old_today.update_columns(created_at: noon_today)

    latest_today = create_cron_scan("Today Story 2", @channel, worthiness: 80)
    latest_today.update_columns(created_at: noon_today + 1.hour)

    yesterday = create_cron_scan("Yesterday Story", @channel, worthiness: 70)
    yesterday.update_columns(created_at: noon_today - 1.day)

    get admin_story_finder_path
    assert_response :success
    # Should have day labels (not raw timestamps)
    assert_match "Today", response.body
    assert_match "Yesterday", response.body
    # Today's pill links to the latest scan, NOT the older one
    assert_match "scan_id=#{latest_today.id}", response.body
    assert_no_match(/scan_id=#{old_today.id}/, response.body)
  end

  test "day pill links to latest scan for that day" do
    # Create 2 scans on the same day — pill should link to the more recent one.
    # Pin both to noon today to eliminate any midnight-crossing issues in CI.
    noon_today = Time.current.beginning_of_day + 12.hours
    old_scan = create_cron_scan("Old Today", @channel, worthiness: 60)
    old_scan.update_columns(created_at: noon_today)

    new_scan = create_cron_scan("New Today", @channel, worthiness: 80)
    new_scan.update_columns(created_at: noon_today + 1.hour)

    get admin_story_finder_path
    assert_response :success
    # The "Today" pill should link to the newer scan
    assert_match "scan_id=#{new_scan.id}", response.body
    # The older scan should NOT have its own pill (both grouped under same day)
    assert_no_match(/scan_id=#{old_scan.id}/, response.body)
  end

  test "channel badge is prominent on cluster cards" do
    create_cron_scan_with_clusters
    get admin_story_finder_path
    assert_response :success
    assert_match "channel-badge-prominent", response.body
  end

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_story_finder_path
    assert_redirected_to root_path
  end

  # ═══════════════════════════════════════════════════════════════
  # Source Toggle: Meetings
  # ═══════════════════════════════════════════════════════════════

  test "source=meetings shows meeting-sourced scans" do
    meeting_scan = create_meeting_scan("Climate Plan Gutted", 92)
    get admin_story_finder_path(source: "meetings")
    assert_response :success
    assert_match "Climate Plan Gutted", response.body
    assert_match "Meetings", response.body
    # Meeting editorial brief renders inline (not behind toggle)
    assert_match "meeting-brief", response.body
    assert_match "WHAT HAPPENED", response.body
  end

  test "source=meetings excludes news scans" do
    create_cron_scan_with_clusters
    create_meeting_scan("Meeting Story", 80)
    get admin_story_finder_path(source: "meetings")
    assert_response :success
    assert_match "Meeting Story", response.body
    assert_no_match "Housing Boom", response.body
  end

  test "source=news excludes meeting scans" do
    create_cron_scan_with_clusters
    create_meeting_scan("Meeting Story", 80)
    get admin_story_finder_path(source: "news")
    assert_response :success
    assert_match "Housing Boom", response.body
    assert_no_match "Meeting Story", response.body
  end

  test "default source is news" do
    create_cron_scan_with_clusters
    create_meeting_scan("Meeting Story", 80)
    get admin_story_finder_path
    assert_response :success
    assert_match "Housing Boom", response.body
    assert_no_match "Meeting Story", response.body
  end

  test "invalid source param falls back to news" do
    create_cron_scan_with_clusters
    get admin_story_finder_path(source: "bogus")
    assert_response :success
    assert_match "Housing Boom", response.body
  end

  test "meetings empty state links to civic alerts" do
    get admin_story_finder_path(source: "meetings")
    assert_response :success
    assert_match "No meeting transcripts processed yet", response.body
    assert_match admin_civic_alerts_path, response.body
  end

  test "meeting pills show office title and date" do
    create_meeting_scan("Meeting Story", 80)
    get admin_story_finder_path(source: "meetings")
    assert_response :success
    assert_match "meeting-pill", response.body
    assert_match "Board of Supervisors", response.body
  end

  test "meetings view hides channel filter and scan button" do
    create_meeting_scan("Meeting Story", 80)
    get admin_story_finder_path(source: "meetings")
    assert_response :success
    # Channel filter div should not be rendered (CSS class exists in styles, but not as a div)
    assert_no_match '<div class="channel-filter">', response.body
    assert_no_match "Scan All Channels", response.body
  end

  test "meeting scan_id selects specific meeting scan" do
    scan1 = create_meeting_scan("First Meeting Story", 70)
    scan2 = create_meeting_scan("Second Meeting Story", 85)
    get admin_story_finder_path(source: "meetings", scan_id: scan1.id)
    assert_response :success
    assert_match "First Meeting Story", response.body
    assert_no_match "Second Meeting Story", response.body
  end

  # ═══════════════════════════════════════════════════════════════
  # Scan All
  # ═══════════════════════════════════════════════════════════════

  test "scan_all enqueues NewsScanJob" do
    assert_enqueued_with(job: NewsScanJob) do
      post admin_story_finder_scan_all_path
    end
    assert_redirected_to admin_story_finder_path
    assert_match "Scanning", flash[:notice]
  end

  test "scan_all rejects when scan already active" do
    NewsScan.create!(status: "searching", started_at: Time.current, channel_id: nil)

    assert_no_enqueued_jobs(only: NewsScanJob) do
      post admin_story_finder_scan_all_path
    end
    assert_redirected_to admin_story_finder_path
    assert_match "already in progress", flash[:alert]
  end

  # ═══════════════════════════════════════════════════════════════
  # Scan Status
  # ═══════════════════════════════════════════════════════════════

  test "scan_status returns scanning when active" do
    NewsScan.create!(status: "searching", started_at: Time.current, channel_id: nil)

    get admin_story_finder_scan_status_path, as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "scanning", data["status"]
    assert_equal 1, data["active_count"]
  end

  test "scan_status returns complete when no active scans" do
    get admin_story_finder_scan_status_path, as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "complete", data["status"]
  end

  private

  def create_cron_scan_with_clusters
    scan = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current, channel_id: nil)
    a1 = scan.news_scan_articles.create!(channel: @channel, url: "https://example.com/housing", title: "Housing Article")
    a2 = scan.news_scan_articles.create!(channel: @channel2, url: "https://example.com/crime", title: "Crime Article")
    scan.news_scan_clusters.create!(
      channel: @channel, headline: "Housing Boom", worthiness_score: 85,
      article_ids: [a1.id], why_interesting: "Big housing news"
    )
    scan.news_scan_clusters.create!(
      channel: @channel2, headline: "Crime Drop", worthiness_score: 72,
      article_ids: [a2.id], why_interesting: "Crime stats down"
    )
    scan.update!(article_count: 2, cluster_count: 2)
    scan
  end

  def create_meeting_scan(headline, worthiness)
    meeting = meetings(:adjourned_meeting)
    scan = NewsScan.create!(
      status: "complete", started_at: 1.minute.ago, completed_at: Time.current,
      meeting: meeting
    )
    scan.news_scan_clusters.create!(
      headline: headline, worthiness_score: worthiness,
      article_ids: [], why_interesting: "test meeting cluster",
      editorial_brief: "**WHAT HAPPENED:** Test meeting editorial brief with RAG context.",
      evidence_preview: [{ title: "Speaker Quote", key_quote: "This is important" }]
    )
    scan.update!(cluster_count: 1)
    scan
  end

  def create_cron_scan(headline, channel, worthiness: 70)
    scan = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current, channel_id: nil)
    article = scan.news_scan_articles.create!(channel: channel, url: "https://example.com/#{headline.parameterize}", title: headline)
    scan.news_scan_clusters.create!(
      channel: channel, headline: headline, worthiness_score: worthiness,
      article_ids: [article.id], why_interesting: "test"
    )
    scan.update!(article_count: 1, cluster_count: 1)
    scan
  end
end
