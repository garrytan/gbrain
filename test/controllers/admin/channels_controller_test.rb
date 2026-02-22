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

  test "scan_now triggers scan and redirects" do
    ExaService.any_instance.stubs(:search).returns([])

    post scan_now_admin_channel_path(@channel)
    assert_redirected_to admin_channel_path(@channel)
    assert_match "Scan complete", flash[:notice]
  end
end
