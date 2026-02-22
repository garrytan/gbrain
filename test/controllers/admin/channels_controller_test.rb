require "test_helper"

class Admin::ChannelsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @channel = channels(:housing)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_channels_path
    assert_response :success
  end

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_channels_path
    assert_redirected_to root_path
  end

  test "edit renders form" do
    get edit_admin_channel_path(@channel)
    assert_response :success
  end

  test "update with valid params" do
    patch admin_channel_path(@channel), params: {
      channel: { description: "Updated description" }
    }
    assert_response :redirect
    assert_equal "Updated description", @channel.reload.description
  end

  test "update with invalid params renders form" do
    patch admin_channel_path(@channel), params: {
      channel: { display_name: "" }
    }
    assert_response :unprocessable_entity
  end

  # ═══════════════════════════════════════════════════════════════
  # Show page (Story Finder)
  # ═══════════════════════════════════════════════════════════════

  test "show renders with no scan results" do
    get admin_channel_path(@channel)
    assert_response :success
    assert_select "h1", @channel.display_name
  end

  test "show renders with scan results" do
    scan = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current)
    article = scan.news_scan_articles.create!(
      channel: @channel,
      url: "https://example.com/housing",
      title: "Housing Reform"
    )
    scan.news_scan_clusters.create!(
      channel: @channel,
      headline: "SF Zoning Victory",
      worthiness_score: 85,
      article_ids: [article.id],
      why_interesting: "Major policy shift"
    )
    scan.update!(article_count: 1, cluster_count: 1)

    get admin_channel_path(@channel)
    assert_response :success
    assert_match "SF Zoning Victory", response.body
    assert_match "85", response.body
  end

  test "show with scan_id loads that scan's clusters" do
    # Create two scans with data for this channel
    old_scan = NewsScan.create!(status: "complete", started_at: 2.hours.ago, completed_at: 2.hours.ago)
    old_article = old_scan.news_scan_articles.create!(channel: @channel, url: "https://example.com/old", title: "Old Article")
    old_scan.news_scan_clusters.create!(
      channel: @channel, headline: "Old Cluster", worthiness_score: 70,
      article_ids: [old_article.id], why_interesting: "Old news"
    )
    old_scan.update!(article_count: 1, cluster_count: 1)

    new_scan = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current)
    new_article = new_scan.news_scan_articles.create!(channel: @channel, url: "https://example.com/new", title: "New Article")
    new_scan.news_scan_clusters.create!(
      channel: @channel, headline: "New Cluster", worthiness_score: 90,
      article_ids: [new_article.id], why_interesting: "New news"
    )
    new_scan.update!(article_count: 1, cluster_count: 1)

    # Request with old scan_id — should show old cluster, not new
    get admin_channel_path(@channel, scan_id: old_scan.id)
    assert_response :success
    assert_match "Old Cluster", response.body
    assert_no_match "New Cluster", response.body
  end

  test "scan_now queues job and redirects" do
    assert_enqueued_with(job: NewsScanChannelJob) do
      post scan_now_admin_channel_path(@channel)
    end
    assert_redirected_to admin_channel_path(@channel)
    assert_match "Scanning", flash[:notice]
  end

  # ═══════════════════════════════════════════════════════════════
  # Scan Status (polling endpoint)
  # ═══════════════════════════════════════════════════════════════

  test "scan_status returns in-progress status" do
    NewsScan.create!(status: "searching", started_at: Time.current)

    get scan_status_admin_channel_path(@channel), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "searching", data["status"]
  end

  test "scan_status returns complete when no active scan" do
    NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current, article_count: 5, cluster_count: 2)

    get scan_status_admin_channel_path(@channel), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "complete", data["status"]
    assert_equal 5, data["article_count"]
  end

  test "scan_status returns none when no scans exist" do
    get scan_status_admin_channel_path(@channel), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "none", data["status"]
  end
end
