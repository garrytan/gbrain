require "test_helper"

class Admin::EmailStatsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    Rails.cache.clear
  end

  # ═══ show ═══

  test "show renders successfully" do
    get admin_email_stats_path
    assert_response :success
    assert_select "h1", "Email Engagement"
  end

  test "show displays KPI cards with data" do
    seed_email_events(sent: 100, delivered: 95, clicked: 20, mailer_class: "DigestMailer_digest")
    get admin_email_stats_path
    assert_response :success

    assert_select ".stat-card", minimum: 4
    assert_match "100", response.body  # sent count
  end

  test "show handles empty state without crash" do
    get admin_email_stats_path
    assert_response :success
    assert_match "0.0%", response.body
  end

  test "show filters by days param 7" do
    EmailEvent.create!(email_address: "recent@example.com", event_type: "sent",
      mailer_class: "DigestMailer_digest", created_at: 5.days.ago)
    EmailEvent.create!(email_address: "old@example.com", event_type: "sent",
      mailer_class: "DigestMailer_digest", created_at: 40.days.ago)

    get admin_email_stats_path(days: 7)
    assert_response :success
    assert_select ".btn-tab-active", text: "7 days"
  end

  test "show filters by days param 90" do
    EmailEvent.create!(email_address: "recent@example.com", event_type: "sent",
      mailer_class: "DigestMailer_digest", created_at: 5.days.ago)
    EmailEvent.create!(email_address: "old@example.com", event_type: "sent",
      mailer_class: "DigestMailer_digest", created_at: 60.days.ago)

    get admin_email_stats_path(days: 90)
    assert_response :success
    assert_select ".btn-tab-active", text: "90 days"
  end

  test "show defaults invalid days to 30" do
    get admin_email_stats_path(days: 999)
    assert_response :success
    assert_select ".btn-tab-active", text: "30 days"
  end

  test "show displays mailer breakdown table" do
    seed_email_events(sent: 50, delivered: 48, clicked: 10, mailer_class: "DigestMailer_digest")
    get admin_email_stats_path
    assert_response :success
    assert_match "DigestMailer digest", response.body
  end

  test "show displays sparkline SVG when click data exists" do
    seed_email_events(sent: 50, delivered: 48, clicked: 10, mailer_class: "DigestMailer_digest")
    get admin_email_stats_path
    assert_response :success
    # Sparkline SVG or dash should be present
    assert_match(/<svg|—/, response.body)
  end

  test "show displays top clicked links" do
    3.times do |i|
      EmailEvent.create!(email_address: "u#{i}@example.com", event_type: "clicked",
        resend_email_id: "re_top_#{i}", clicked_url: "https://garryslist.org/popular-post")
    end

    get admin_email_stats_path
    assert_response :success
    assert_match "popular-post", response.body
  end

  test "show displays unengaged members count" do
    user = users(:verified_user)
    5.times do |i|
      EmailEvent.create!(email_address: user.email_address, event_type: "sent",
        user_id: user.id, resend_email_id: "re_uneng_#{i}")
    end

    get admin_email_stats_path
    assert_response :success
    assert_match "Unengaged Members", response.body
  end

  test "show caps click rate at 100 percent" do
    # More unique clicks than delivered (data anomaly) should cap at 100%
    seed_email_events(sent: 10, delivered: 5, clicked: 10, mailer_class: "TestMailer_test")
    get admin_email_stats_path
    assert_response :success
    # KPI card click rate should be capped at 100.0%
    assert_select ".stat-card .stat-value", text: /100\.0%/
    # Table should show 100.0% max for the mailer row, not 200%
    assert_match "100.0%", response.body
    assert_no_match "200.0%", response.body
  end

  test "show displays weekly breakdown section" do
    seed_email_events(sent: 20, delivered: 18, clicked: 5, mailer_class: "DigestMailer_digest")
    get admin_email_stats_path
    assert_response :success
    assert_match "Weekly breakdown", response.body
  end

  # ═══ auth ═══

  test "requires admin access" do
    delete session_path
    non_admin = users(:verified_user)
    sign_in_as(non_admin)

    get admin_email_stats_path
    assert_response :not_found
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def seed_email_events(sent:, delivered:, clicked:, mailer_class: nil)
    base = { mailer_class: mailer_class }
    { sent: sent, delivered: delivered, clicked: clicked }.each do |type, count|
      count.times do |i|
        attrs = {
          email_address: "user#{rand(10000)}@example.com",
          event_type: type.to_s,
          resend_email_id: "re_#{type}_#{i}_#{SecureRandom.hex(4)}",
          **base
        }
        attrs[:clicked_url] = "https://garryslist.org/post-#{i}" if type == :clicked
        EmailEvent.create!(**attrs)
      end
    end
  end
end
