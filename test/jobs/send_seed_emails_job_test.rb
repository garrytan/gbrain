require "test_helper"

class SendSeedEmailsJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @spam_test = SpamTest.create!(status: "processing", email_type: "digest")
    @seed_emails = ["seed1@test.com", "seed2@test.com"]

    Rails.application.credentials.stubs(:dig).with(:resend, :api_key).returns("test_resend_key")

    # Stub the renderer — job should use it to get HTML + subject
    SpamTestEmailRenderer.stubs(:render).returns({
      html: "<html><body>Test email</body></html>",
      subject: "Test subject"
    })
  end

  test "uses default queue" do
    assert_equal "default", SendSeedEmailsJob.new.queue_name
  end

  test "sends emails and enqueues PollSpamTestJob" do
    stub_successful_send

    assert_enqueued_with(job: PollSpamTestJob) do
      SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails, nil, "digest")
    end
  end

  test "calls renderer with email_type and mailreach_code" do
    stub_successful_send

    SpamTestEmailRenderer.expects(:render).with("event_initial_invite", mailreach_code: "MR-123").returns({
      html: "<html><body>Event</body></html>",
      subject: "Event subject"
    })

    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails, "MR-123", "event_initial_invite")
  end

  test "stores rendered HTML on spam test" do
    stub_successful_send

    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails, nil, "digest")

    @spam_test.reload
    assert_equal "<html><body>Test email</body></html>", @spam_test.rendered_html
  end

  test "skips if spam test already failed" do
    @spam_test.update!(status: "failed")

    Net::HTTP.any_instance.expects(:request).never

    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails)
  end

  test "skips if spam test already cancelled" do
    @spam_test.update!(status: "cancelled")

    Net::HTTP.any_instance.expects(:request).never

    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails)
  end

  test "marks failed if all emails fail" do
    stub_failed_send

    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails)

    @spam_test.reload
    assert_equal "failed", @spam_test.status
    assert_includes @spam_test.error_message, "All seed emails failed"
  end

  test "still enqueues poll job if some emails succeed" do
    # First call succeeds, second fails
    success_response = mock
    success_response.stubs(:is_a?).with(Net::HTTPSuccess).returns(true)
    success_response.stubs(:is_a?).with(Net::HTTPCreated).returns(false)

    fail_response = mock
    fail_response.stubs(:is_a?).with(Net::HTTPSuccess).returns(false)
    fail_response.stubs(:is_a?).with(Net::HTTPCreated).returns(false)
    fail_response.stubs(:code).returns("500")
    fail_response.stubs(:body).returns("error")

    http = mock
    http.stubs(:use_ssl=)
    http.stubs(:open_timeout=)
    http.stubs(:read_timeout=)
    http.stubs(:request).returns(success_response).then.returns(fail_response)
    Net::HTTP.stubs(:new).returns(http)

    assert_enqueued_with(job: PollSpamTestJob) do
      SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails)
    end
  end

  test "marks failed when renderer raises RecordNotFound" do
    SpamTestEmailRenderer.stubs(:render).raises(
      ActiveRecord::RecordNotFound.new("Couldn't find UserEmail")
    )

    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails, nil, "event_you_should_meet")

    @spam_test.reload
    assert_equal "failed", @spam_test.status
    assert_includes @spam_test.error_message, "No recent"
  end

  # ─── From-address subdomain mapping ──────────────────

  test "digest emails send from marketing subdomain" do
    stub_successful_send
    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails, nil, "digest")
    assert_from_domain(:marketing)
  end

  test "event emails send from events subdomain" do
    stub_successful_send
    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails, nil, "event_initial_invite")
    assert_from_domain(:events)
  end

  test "event_you_should_meet sends from events subdomain" do
    stub_successful_send
    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails, nil, "event_you_should_meet")
    assert_from_domain(:events)
  end

  test "welcome emails send from transactional subdomain" do
    stub_successful_send
    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails, nil, "welcome")
    assert_from_domain(:transactional)
  end

  test "unknown email type defaults to notifications subdomain" do
    stub_successful_send
    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails, nil, "something_new")
    assert_from_domain(:notifications)
  end

  test "marks failed when renderer raises ArgumentError" do
    SpamTestEmailRenderer.stubs(:render).raises(ArgumentError.new("Unknown spam test email type: bogus"))

    SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails, nil, "bogus")

    @spam_test.reload
    assert_equal "failed", @spam_test.status
    assert_includes @spam_test.error_message, "Unknown"
  end

  private

  def stub_successful_send
    response = mock
    response.stubs(:is_a?).with(Net::HTTPSuccess).returns(true)
    response.stubs(:is_a?).with(Net::HTTPCreated).returns(false)

    @captured_requests = []
    http = mock
    http.stubs(:use_ssl=)
    http.stubs(:open_timeout=)
    http.stubs(:read_timeout=)
    http.stubs(:request).with { |req| @captured_requests << req; true }.returns(response)
    Net::HTTP.stubs(:new).returns(http)
  end

  def assert_from_domain(category)
    assert @captured_requests.any?, "Expected at least one HTTP request"
    body = JSON.parse(@captured_requests.first.body)
    expected_domain = AppConstants.email_domain(category)
    assert_includes body["from"], "@#{expected_domain}",
      "Expected from-address to use #{expected_domain}, got: #{body["from"]}"
  end

  def stub_failed_send
    response = mock
    response.stubs(:is_a?).with(Net::HTTPSuccess).returns(false)
    response.stubs(:is_a?).with(Net::HTTPCreated).returns(false)
    response.stubs(:code).returns("500")
    response.stubs(:body).returns("error")

    http = mock
    http.stubs(:use_ssl=)
    http.stubs(:open_timeout=)
    http.stubs(:read_timeout=)
    http.stubs(:request).returns(response)
    Net::HTTP.stubs(:new).returns(http)
  end
end
