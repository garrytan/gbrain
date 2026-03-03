require "test_helper"

class SendSeedEmailsJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @spam_test = SpamTest.create!(status: "processing")
    @seed_emails = ["seed1@test.com", "seed2@test.com"]

    Rails.application.credentials.stubs(:dig).with(:resend, :api_key).returns("test_resend_key")
  end

  test "uses low queue" do
    assert_equal "low", SendSeedEmailsJob.new.queue_name
  end

  test "sends emails and enqueues PollSpamTestJob" do
    stub_successful_send

    assert_enqueued_with(job: PollSpamTestJob) do
      SendSeedEmailsJob.perform_now(@spam_test.id, @seed_emails)
    end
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

  private

  def stub_successful_send
    response = mock
    response.stubs(:is_a?).with(Net::HTTPSuccess).returns(true)
    response.stubs(:is_a?).with(Net::HTTPCreated).returns(false)

    http = mock
    http.stubs(:use_ssl=)
    http.stubs(:open_timeout=)
    http.stubs(:read_timeout=)
    http.stubs(:request).returns(response)
    Net::HTTP.stubs(:new).returns(http)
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
