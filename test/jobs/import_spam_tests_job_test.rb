require "test_helper"

class ImportSpamTestsJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    Rails.application.credentials.stubs(:dig).with(:mailreach, :api_key).returns("test_key")
    # Test env uses :null_store — use memory store so we can verify cache writes
    @cache = ActiveSupport::Cache::MemoryStore.new
    Rails.stubs(:cache).returns(@cache)
  end

  test "uses default queue" do
    assert_equal "default", ImportSpamTestsJob.new.queue_name
  end

  test "imports completed tests from MailReach" do
    # List endpoint returns summary but no per-seed results (matches real API)
    mailreach_list = [
      {
        "public_id" => "imported1",
        "completed" => true,
        "summary" => { "INBOX" => 2, "SPAM" => 1 }
      },
      {
        "public_id" => "imported2",
        "completed" => false,
        "summary" => {}
      }
    ]

    # Individual endpoint returns full results with per-seed data
    full_test = {
      "public_id" => "imported1",
      "completed" => true,
      "results" => [
        { "email" => "s1@test.com", "received_in" => "INBOX" },
        { "email" => "s2@test.com", "received_in" => "INBOX" },
        { "email" => "s3@test.com", "received_in" => "SPAM" }
      ]
    }

    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns(mailreach_list).then.returns([])
    MailreachService.any_instance.stubs(:get_spam_test)
      .with("imported1").returns(full_test)

    assert_difference "SpamTest.count", 1 do
      ImportSpamTestsJob.perform_now
    end

    imported = SpamTest.find_by(mailreach_test_id: "imported1")
    assert_equal "completed", imported.status
    assert_in_delta 66.7, imported.inbox_rate, 0.1
    assert_in_delta 33.3, imported.spam_rate, 0.1
    assert_equal 0.0, imported.missing_rate
    assert_equal 3, imported.results_json["results"].size

    result = @cache.read(ImportSpamTestsJob::CACHE_KEY)
    assert_equal 1, result[:imported]
    assert_equal 1, result[:skipped]
    assert_equal 0, result[:errors]
  end

  test "falls back to summary when individual fetch has no results" do
    mailreach_list = [
      {
        "public_id" => "summary_only",
        "completed" => true,
        "summary" => { "INBOX" => 16, "SPAM" => 13 }
      }
    ]

    full_test = {
      "public_id" => "summary_only",
      "completed" => true,
      "results" => []
    }

    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns(mailreach_list).then.returns([])
    MailreachService.any_instance.stubs(:get_spam_test)
      .with("summary_only").returns(full_test)

    assert_difference "SpamTest.count", 1 do
      ImportSpamTestsJob.perform_now
    end

    imported = SpamTest.find_by(mailreach_test_id: "summary_only")
    assert_in_delta 55.2, imported.inbox_rate, 0.1
    assert_in_delta 44.8, imported.spam_rate, 0.1
    assert_equal 0.0, imported.missing_rate
  end

  test "skips already imported tests" do
    SpamTest.create!(mailreach_test_id: "existing1", status: "completed")

    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns([{ "public_id" => "existing1", "completed" => true, "summary" => { "INBOX" => 1 } }])
      .then.returns([])

    assert_no_difference "SpamTest.count" do
      ImportSpamTestsJob.perform_now
    end

    result = @cache.read(ImportSpamTestsJob::CACHE_KEY)
    assert_equal 0, result[:imported]
    assert_equal 1, result[:skipped]
  end

  test "skips tests with no results and no summary" do
    mailreach_list = [
      { "public_id" => "empty1", "completed" => true, "summary" => {} }
    ]

    full_test = {
      "public_id" => "empty1",
      "completed" => true,
      "results" => []
    }

    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns(mailreach_list).then.returns([])
    MailreachService.any_instance.stubs(:get_spam_test)
      .with("empty1").returns(full_test)

    assert_no_difference "SpamTest.count" do
      ImportSpamTestsJob.perform_now
    end
  end

  test "writes failure result to cache on API error" do
    MailreachService.any_instance.stubs(:list_spam_tests).raises(
      MailreachService::ApiError.new("connection refused")
    )

    assert_nothing_raised do
      ImportSpamTestsJob.perform_now
    end

    result = @cache.read(ImportSpamTestsJob::CACHE_KEY)
    assert_equal 0, result[:imported]
    assert_equal 1, result[:errors]
    assert_includes result[:error_messages].first, "connection refused"
  end

  test "continues importing when individual test errors" do
    mailreach_list = [
      { "public_id" => "good1", "completed" => true, "summary" => { "INBOX" => 1 } },
      { "public_id" => "bad1", "completed" => true, "summary" => { "INBOX" => 1 } }
    ]

    good_test = { "public_id" => "good1", "completed" => true,
                  "results" => [{ "received_in" => "INBOX" }] }

    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns(mailreach_list).then.returns([])
    MailreachService.any_instance.stubs(:get_spam_test).with("good1").returns(good_test)
    MailreachService.any_instance.stubs(:get_spam_test).with("bad1")
      .raises(MailreachService::ApiError.new("not found"))

    assert_difference "SpamTest.count", 1 do
      ImportSpamTestsJob.perform_now
    end

    result = @cache.read(ImportSpamTestsJob::CACHE_KEY)
    assert_equal 1, result[:imported]
    assert_equal 1, result[:errors]
    assert_includes result[:error_messages].first, "bad1"
  end

  test "unexpected exceptions bubble up instead of being swallowed" do
    mailreach_list = [
      { "public_id" => "buggy1", "completed" => true, "summary" => { "INBOX" => 1 } }
    ]

    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns(mailreach_list).then.returns([])
    MailreachService.any_instance.stubs(:get_spam_test).with("buggy1")
      .raises(NoMethodError.new("undefined method `foo' for nil"))

    assert_raises(NoMethodError) do
      ImportSpamTestsJob.perform_now
    end
  end

  test "stops at MAX_TESTS cap" do
    tests = (1..250).map do |i|
      { "public_id" => "test#{i}", "completed" => true, "summary" => { "INBOX" => 1 } }
    end

    # mailreach_test_id comes from test_data["public_id"] (unique per test),
    # so the full_test response content doesn't affect uniqueness
    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns(tests).then.returns([])
    MailreachService.any_instance.stubs(:get_spam_test)
      .returns({ "completed" => true, "results" => [{ "received_in" => "INBOX" }] })

    ImportSpamTestsJob.perform_now

    result = @cache.read(ImportSpamTestsJob::CACHE_KEY)
    assert_equal ImportSpamTestsJob::MAX_TESTS, result[:imported]
    assert_equal 0, result[:skipped]
    assert_equal 0, result[:errors]
  end

  test "stops at max page limit" do
    # Every page returns the same test — imported once, then skipped on subsequent pages
    MailreachService.any_instance.stubs(:list_spam_tests).returns([
      { "public_id" => "page_test", "completed" => true, "summary" => { "INBOX" => 1 } }
    ])
    MailreachService.any_instance.stubs(:get_spam_test)
      .returns({ "completed" => true, "results" => [{ "received_in" => "INBOX" }] })

    ImportSpamTestsJob.perform_now

    result = @cache.read(ImportSpamTestsJob::CACHE_KEY)
    # 1 imported on page 0, then skipped on pages 1 through MAX_PAGES-1
    assert_equal 1, result[:imported]
    assert_equal ImportSpamTestsJob::MAX_PAGES - 1, result[:skipped]
    # Total < MAX_TESTS proves page limit was the stopping boundary
    total = result[:imported] + result[:skipped] + result[:errors]
    assert total < ImportSpamTestsJob::MAX_TESTS, "Should stop at page limit, not MAX_TESTS"
  end

  test "sets tested_at from MailReach created_at" do
    created_time = "2024-06-15T10:30:00Z"
    mailreach_list = [
      { "public_id" => "dated1", "completed" => true,
        "summary" => { "INBOX" => 1 }, "created_at" => created_time }
    ]
    full_test = { "completed" => true,
                  "results" => [{ "received_in" => "INBOX" }] }

    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns(mailreach_list).then.returns([])
    MailreachService.any_instance.stubs(:get_spam_test)
      .with("dated1").returns(full_test)

    ImportSpamTestsJob.perform_now

    test_record = SpamTest.find_by(mailreach_test_id: "dated1")
    assert_equal Time.parse(created_time), test_record.tested_at
  end

  test "uses Time.current for tested_at when created_at is missing" do
    mailreach_list = [
      { "public_id" => "nodate1", "completed" => true, "summary" => { "INBOX" => 1 } }
    ]
    full_test = { "completed" => true,
                  "results" => [{ "received_in" => "INBOX" }] }

    MailreachService.any_instance.stubs(:list_spam_tests)
      .returns(mailreach_list).then.returns([])
    MailreachService.any_instance.stubs(:get_spam_test)
      .with("nodate1").returns(full_test)

    freeze_time do
      ImportSpamTestsJob.perform_now
      test_record = SpamTest.find_by(mailreach_test_id: "nodate1")
      assert_equal Time.current, test_record.tested_at
    end
  end
end
