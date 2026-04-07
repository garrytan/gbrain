require "test_helper"

class PollSpamTestJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    Rails.application.credentials.stubs(:dig).with(:mailreach, :api_key).returns("test_key")
    @spam_test = SpamTest.create!(status: "processing", mailreach_test_id: "test123")
  end

  test "uses default queue" do
    assert_equal "default", PollSpamTestJob.new.queue_name
  end

  test "marks completed with results when test is done" do
    response = {
      "completed" => true,
      "results" => [
        { "email" => "seed1@test.com", "received_in" => "inbox" },
        { "email" => "seed2@test.com", "received_in" => "inbox" },
        { "email" => "seed3@test.com", "received_in" => "spam" },
        { "email" => "seed4@test.com", "received_in" => nil }
      ]
    }

    MailreachService.any_instance.stubs(:get_spam_test).with("test123").returns(response)

    PollSpamTestJob.perform_now(@spam_test.id, 0)

    @spam_test.reload
    assert_equal "completed", @spam_test.status
    assert_equal 50.0, @spam_test.inbox_rate   # 2/4
    assert_equal 25.0, @spam_test.spam_rate    # 1/4
    assert_equal 25.0, @spam_test.missing_rate # 1/4
  end

  test "re-enqueues when test still processing" do
    response = { "completed" => false, "results" => [] }
    MailreachService.any_instance.stubs(:get_spam_test).returns(response)

    assert_enqueued_with(job: PollSpamTestJob) do
      PollSpamTestJob.perform_now(@spam_test.id, 3)
    end

    @spam_test.reload
    assert_equal "processing", @spam_test.status
  end

  test "marks failed after max attempts" do
    response = { "completed" => false, "results" => [] }
    MailreachService.any_instance.stubs(:get_spam_test).returns(response)

    PollSpamTestJob.perform_now(@spam_test.id, 10)

    @spam_test.reload
    assert_equal "failed", @spam_test.status
    assert_includes @spam_test.error_message, "timed out"
  end

  test "skips if already completed" do
    @spam_test.update!(status: "completed")

    MailreachService.any_instance.expects(:get_spam_test).never

    PollSpamTestJob.perform_now(@spam_test.id, 0)
  end

  test "skips if cancelled" do
    @spam_test.update!(status: "cancelled")

    MailreachService.any_instance.expects(:get_spam_test).never

    PollSpamTestJob.perform_now(@spam_test.id, 0)
  end

  test "marks failed with no results" do
    response = { "completed" => true, "results" => [] }
    MailreachService.any_instance.stubs(:get_spam_test).returns(response)

    PollSpamTestJob.perform_now(@spam_test.id, 0)

    @spam_test.reload
    assert_equal "failed", @spam_test.status
    assert_includes @spam_test.error_message, "No results"
  end

  test "retries on API error before max attempts" do
    MailreachService.any_instance.stubs(:get_spam_test).raises(
      MailreachService::ApiError.new("timeout")
    )

    assert_enqueued_with(job: PollSpamTestJob) do
      PollSpamTestJob.perform_now(@spam_test.id, 3)
    end

    @spam_test.reload
    assert_equal "processing", @spam_test.status
  end

  test "marks failed on API error at max attempts" do
    MailreachService.any_instance.stubs(:get_spam_test).raises(
      MailreachService::ApiError.new("timeout")
    )

    PollSpamTestJob.perform_now(@spam_test.id, 10)

    @spam_test.reload
    assert_equal "failed", @spam_test.status
    assert_includes @spam_test.error_message, "API error"
  end
end
