require "test_helper"

class Admin::DeliverabilityControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    Rails.cache.clear
  end

  # ═══ show ═══

  test "show renders successfully" do
    get admin_deliverability_path
    assert_response :success
    assert_select "h1", "Email Deliverability"
  end

  # ═══ resend email metrics ═══

  test "show displays resend email metrics KPI cards" do
    seed_email_events(sent: 100, delivered: 95, bounced: 2, complained: 1, clicked: 20, mailer_class: "DigestMailer_digest")
    get admin_deliverability_path
    assert_response :success

    assert_match "Resend Email Metrics", response.body
    assert_match "95.0%", response.body  # delivery rate
    assert_match "2.0%", response.body   # bounce rate
    assert_match "1.0%", response.body   # complaint rate
    assert_match "DigestMailer digest", response.body # mailer breakdown
  end

  test "show handles empty email metrics without crash" do
    get admin_deliverability_path
    assert_response :success
    assert_match "0.0%", response.body
  end

  test "show handles zero-division when only bounced events exist" do
    EmailEvent.create!(email_address: "test@example.com", event_type: "bounced", payload: {})
    get admin_deliverability_path
    assert_response :success
    assert_no_match(/NaN/, response.body)
  end

  test "show filters email metrics by days param" do
    EmailEvent.create!(email_address: "recent@example.com", event_type: "sent", payload: {}, created_at: 5.days.ago)
    EmailEvent.create!(email_address: "old@example.com", event_type: "sent", payload: {}, created_at: 40.days.ago)

    get admin_deliverability_path(days: 7)
    assert_response :success
    assert_select ".btn-tab-active", text: "7 days"
    assert_select ".stat-card .stat-value", text: "1"

    Rails.cache.clear

    get admin_deliverability_path(days: 90)
    assert_response :success
    assert_select ".stat-card .stat-value", text: "2"
  end

  test "show defaults invalid days param to 30" do
    get admin_deliverability_path(days: 999)
    assert_response :success
    assert_select ".btn-tab-active", text: "30 days"
  end

  test "show displays spam tests" do
    SpamTest.create!(status: "completed", inbox_rate: 90.0, spam_rate: 5.0, missing_rate: 5.0, created_at: 1.hour.ago)
    SpamTest.create!(status: "processing", created_at: Time.current)

    get admin_deliverability_path
    assert_response :success
    assert_select "table tbody tr" # has table rows
  end

  test "show empty state when no data" do
    get admin_deliverability_path
    assert_response :success
    assert_select ".text-light", /No spam tests yet/
  end

  test "show displays cancel button when test in progress" do
    SpamTest.create!(status: "processing")

    get admin_deliverability_path
    assert_response :success
    assert_select "a", /Cancel/
  end

  test "show enables button when no test in progress" do
    get admin_deliverability_path
    assert_response :success
    assert_select "button.btn-primary", /Configure and Run Spam Test/
  end

  test "show renders email type dropdown" do
    get admin_deliverability_path
    assert_response :success
    assert_select "select[name='email_type']" do
      assert_select "option", count: SpamTest::EMAIL_TYPES.size
    end
  end

  test "show with all param shows all tests" do
    25.times { |i| SpamTest.create!(status: "completed", created_at: i.hours.ago) }

    get admin_deliverability_path(all: "1")
    assert_response :success
  end

  # ═══ run_spam_test ═══

  test "run_spam_test creates test and redirects" do
    assert_difference "SpamTest.count", 1 do
      post run_spam_test_admin_deliverability_path
    end

    assert_redirected_to admin_deliverability_path
    assert_equal "Spam test started. Results will appear in a few minutes.", flash[:notice]

    spam_test = SpamTest.last
    assert_equal "pending", spam_test.status
    assert_equal @admin, spam_test.triggered_by
    assert_equal "digest", spam_test.email_type
  end

  test "run_spam_test accepts email_type param" do
    assert_difference "SpamTest.count", 1 do
      post run_spam_test_admin_deliverability_path, params: { email_type: "event_initial_invite" }
    end

    spam_test = SpamTest.last
    assert_equal "event_initial_invite", spam_test.email_type
  end

  test "run_spam_test defaults to digest when email_type is blank" do
    assert_difference "SpamTest.count", 1 do
      post run_spam_test_admin_deliverability_path, params: { email_type: "" }
    end

    spam_test = SpamTest.last
    assert_equal "digest", spam_test.email_type
  end

  test "run_spam_test blocks when test already processing" do
    SpamTest.create!(status: "processing")

    assert_no_difference "SpamTest.count" do
      post run_spam_test_admin_deliverability_path
    end

    assert_redirected_to admin_deliverability_path
    assert_equal "A spam test is already in progress.", flash[:alert]
  end

  test "run_spam_test blocks when test is pending" do
    SpamTest.create!(status: "pending")

    assert_no_difference "SpamTest.count" do
      post run_spam_test_admin_deliverability_path
    end

    assert_redirected_to admin_deliverability_path
    assert_equal "A spam test is already in progress.", flash[:alert]
  end

  # ═══ cancel_spam_test ═══

  test "cancel_spam_test cancels processing test" do
    spam_test = SpamTest.create!(status: "processing")

    post cancel_spam_test_admin_deliverability_path

    assert_redirected_to admin_deliverability_path
    assert_equal "Spam test cancelled.", flash[:notice]

    spam_test.reload
    assert_equal "cancelled", spam_test.status
  end

  test "cancel_spam_test cancels pending test" do
    spam_test = SpamTest.create!(status: "pending")

    post cancel_spam_test_admin_deliverability_path

    assert_redirected_to admin_deliverability_path
    assert_equal "Spam test cancelled.", flash[:notice]

    spam_test.reload
    assert_equal "cancelled", spam_test.status
  end

  test "cancel_spam_test when no test in progress" do
    post cancel_spam_test_admin_deliverability_path

    assert_redirected_to admin_deliverability_path
    assert_equal "No test in progress to cancel.", flash[:alert]
  end

  # ═══ spam_test_status ═══

  test "spam_test_status returns JSON" do
    spam_test = SpamTest.create!(
      status: "completed",
      inbox_rate: 85.0,
      spam_rate: 10.0,
      missing_rate: 5.0
    )

    get spam_test_status_admin_deliverability_path(id: spam_test.id)
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal "completed", json["status"]
    assert_equal 85.0, json["inbox_rate"].to_f
    assert_equal 10.0, json["spam_rate"].to_f
    assert_equal 5.0, json["missing_rate"].to_f
  end

  test "spam_test_status returns processing status" do
    spam_test = SpamTest.create!(status: "processing")

    get spam_test_status_admin_deliverability_path(id: spam_test.id)
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal "processing", json["status"]
    assert_nil json["inbox_rate"]
  end

  # ═══ spam_test_detail ═══

  test "spam_test_detail renders for completed test with results" do
    spam_test = SpamTest.create!(
      status: "completed",
      inbox_rate: 80.0,
      spam_rate: 20.0,
      missing_rate: 0,
      results_json: {
        "results" => [
          { "provider" => "gmail", "email" => "test@gmail.com", "received_in" => "INBOX" },
          { "provider" => "outlook", "email" => "test@outlook.com", "received_in" => "SPAM" }
        ],
        "final_score" => 7.5,
        "sending_provider" => "amazonses.com"
      }
    )

    get spam_test_detail_admin_deliverability_path(id: spam_test.id)
    assert_response :success
    assert_select "h1", /Spam Test/
    assert_select "table" # provider breakdown table
  end

  test "spam_test_detail redirects when no results" do
    spam_test = SpamTest.create!(status: "pending")

    get spam_test_detail_admin_deliverability_path(id: spam_test.id)
    assert_redirected_to admin_deliverability_path
    assert_equal "No detailed results available for this test.", flash[:alert]
  end

  # ═══ spam_test_preview ═══

  test "spam_test_preview renders raw HTML" do
    spam_test = SpamTest.create!(
      status: "completed",
      rendered_html: "<html><body><h1>Hello</h1></body></html>"
    )

    get spam_test_preview_admin_deliverability_path(id: spam_test.id)
    assert_response :success
    assert_includes response.body, "<h1>Hello</h1>"
  end

  test "spam_test_preview redirects when no rendered HTML" do
    spam_test = SpamTest.create!(status: "completed")

    get spam_test_preview_admin_deliverability_path(id: spam_test.id)
    assert_redirected_to admin_deliverability_path
    assert_equal "No preview available for this test.", flash[:alert]
  end

  # ═══ import result banner ═══

  test "show displays import result banner on success" do
    cache = ActiveSupport::Cache::MemoryStore.new
    cache.write(ImportSpamTestsJob::CACHE_KEY, {
      imported: 2, skipped: 3, errors: 0,
      error_messages: [], completed_at: Time.current
    })
    Rails.stubs(:cache).returns(cache)

    get admin_deliverability_path
    assert_response :success
    assert_match "2 imported", response.body
    assert_match "3 skipped", response.body
  end

  test "show displays import error banner" do
    cache = ActiveSupport::Cache::MemoryStore.new
    cache.write(ImportSpamTestsJob::CACHE_KEY, {
      imported: 0, skipped: 0, errors: 1,
      error_messages: ["connection refused"], completed_at: Time.current
    })
    Rails.stubs(:cache).returns(cache)

    get admin_deliverability_path
    assert_response :success
    assert_match "Last import failed", response.body
    assert_match "connection refused", response.body
  end

  # ═══ import_spam_tests ═══

  test "import_spam_tests enqueues job and redirects" do
    assert_enqueued_with(job: ImportSpamTestsJob) do
      post import_spam_tests_admin_deliverability_path
    end

    assert_redirected_to admin_deliverability_path
    assert_includes flash[:notice], "Import started"
  end

  # ═══ auth ═══

  test "requires admin access" do
    delete session_path # sign out
    non_admin = users(:verified_user)
    sign_in_as(non_admin)

    get admin_deliverability_path
    assert_response :redirect # admin base controller redirects non-admins
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def seed_email_events(sent:, delivered:, bounced:, complained:, clicked:, mailer_class: nil)
    base = { mailer_class: mailer_class, payload: {} }
    { sent: sent, delivered: delivered, bounced: bounced, complained: complained, clicked: clicked }.each do |type, count|
      count.times do |i|
        EmailEvent.create!(
          email_address: "user#{rand(1000)}@example.com",
          event_type: type.to_s,
          resend_email_id: "re_#{type}_#{i}_#{SecureRandom.hex(4)}",
          **base
        )
      end
    end
  end
end
