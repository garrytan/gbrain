require "test_helper"

class ImportSpamTestsJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    Rails.application.credentials.stubs(:dig).with(:mailreach, :api_key).returns("test_key")
  end

  test "uses low queue" do
    assert_equal "low", ImportSpamTestsJob.new.queue_name
  end

  test "imports completed tests from MailReach" do
    mailreach_data = [
      {
        "public_id" => "imported1",
        "completed" => true,
        "results" => [
          { "email" => "s1@test.com", "received_in" => "inbox" },
          { "email" => "s2@test.com", "received_in" => "inbox" },
          { "email" => "s3@test.com", "received_in" => "spam" }
        ]
      },
      {
        "public_id" => "imported2",
        "completed" => false,
        "results" => []
      }
    ]

    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns(mailreach_data).then.returns([])

    assert_difference "SpamTest.count", 1 do
      ImportSpamTestsJob.perform_now
    end

    imported = SpamTest.find_by(mailreach_test_id: "imported1")
    assert_equal "completed", imported.status
    assert_in_delta 66.7, imported.inbox_rate, 0.1
    assert_in_delta 33.3, imported.spam_rate, 0.1
    assert_equal 0.0, imported.missing_rate
  end

  test "skips already imported tests" do
    SpamTest.create!(mailreach_test_id: "existing1", status: "completed")

    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns([{ "public_id" => "existing1", "completed" => true, "results" => [{ "received_in" => "inbox" }] }])
      .then.returns([])

    assert_no_difference "SpamTest.count" do
      ImportSpamTestsJob.perform_now
    end
  end

  test "skips tests with no results" do
    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns([{ "public_id" => "empty1", "completed" => true, "results" => [] }])
      .then.returns([])

    assert_no_difference "SpamTest.count" do
      ImportSpamTestsJob.perform_now
    end
  end

  test "handles API error without raising" do
    MailreachService.any_instance.stubs(:list_spam_tests).raises(
      MailreachService::ApiError.new("connection refused")
    )

    assert_nothing_raised do
      ImportSpamTestsJob.perform_now
    end
  end

  test "stops at max page limit" do
    # Always return data — simulates stuck API returning same page repeatedly
    MailreachService.any_instance.stubs(:list_spam_tests).returns([
      { "public_id" => "infinite", "completed" => true,
        "results" => [{ "received_in" => "inbox" }] }
    ])

    assert_nothing_raised do
      ImportSpamTestsJob.perform_now
    end
  end
end
