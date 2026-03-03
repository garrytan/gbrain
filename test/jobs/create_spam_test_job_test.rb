require "test_helper"

class CreateSpamTestJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    Rails.application.credentials.stubs(:dig).with(:mailreach, :api_key).returns("test_key")
  end

  test "uses default queue" do
    assert_equal "default", CreateSpamTestJob.new.queue_name
  end

  test "creates MailReach test and enqueues SendSeedEmailsJob" do
    spam_test = SpamTest.create!(status: "pending")

    mailreach_response = {
      "public_id" => "test123",
      "results" => [
        { "email" => "seed1@test.com" },
        { "email" => "seed2@test.com" }
      ]
    }

    MailreachService.any_instance.stubs(:create_spam_test).returns(mailreach_response)

    assert_enqueued_with(job: SendSeedEmailsJob) do
      CreateSpamTestJob.perform_now(spam_test.id)
    end

    spam_test.reload
    assert_equal "processing", spam_test.status
    assert_equal "test123", spam_test.mailreach_test_id
  end

  test "skips if already completed" do
    spam_test = SpamTest.create!(status: "completed")

    MailreachService.any_instance.expects(:create_spam_test).never

    CreateSpamTestJob.perform_now(spam_test.id)
  end

  test "skips if already failed" do
    spam_test = SpamTest.create!(status: "failed", error_message: "old error")

    MailreachService.any_instance.expects(:create_spam_test).never

    CreateSpamTestJob.perform_now(spam_test.id)
  end

  test "skips if cancelled" do
    spam_test = SpamTest.create!(status: "cancelled")

    MailreachService.any_instance.expects(:create_spam_test).never

    CreateSpamTestJob.perform_now(spam_test.id)
  end

  test "skips update if cancelled during API call" do
    spam_test = SpamTest.create!(status: "pending")

    mailreach_response = {
      "public_id" => "test123",
      "results" => [{ "email" => "seed1@test.com" }]
    }

    MailreachService.any_instance.stubs(:create_spam_test).returns(mailreach_response)

    # Cancel happens while API call is in flight
    spam_test.mark_cancelled!

    CreateSpamTestJob.perform_now(spam_test.id)

    spam_test.reload
    assert_equal "cancelled", spam_test.status
    assert_nil spam_test.mailreach_test_id
  end

  test "marks failed on API error" do
    spam_test = SpamTest.create!(status: "pending")

    MailreachService.any_instance.stubs(:create_spam_test).raises(
      MailreachService::ApiError.new("connection refused")
    )

    CreateSpamTestJob.perform_now(spam_test.id)

    spam_test.reload
    assert_equal "failed", spam_test.status
    assert_includes spam_test.error_message, "MailReach API error"
  end
end
