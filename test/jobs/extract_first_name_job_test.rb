require "test_helper"

class ExtractFirstNameJobTest < ActiveSupport::TestCase
  test "extracts first name via Haiku and stores it" do
    user = users(:verified_user)
    assert_nil user.first_name_extracted

    # AnthropicAdapter is globally stubbed to return text content
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      "content" => [{ "type" => "text", "text" => "Verified" }]
    })

    ExtractFirstNameJob.perform_now(user.id)

    user.reload
    assert_equal "Verified", user.first_name_extracted
  end

  test "falls back to split on Haiku failure" do
    user = users(:verified_user)

    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API down")

    ExtractFirstNameJob.perform_now(user.id)

    user.reload
    # "Verified User" → "Verified"
    assert_equal "Verified", user.first_name_extracted
  end

  test "does nothing for non-existent user" do
    assert_nothing_raised do
      ExtractFirstNameJob.perform_now(999_999)
    end
  end

  test "does nothing for user with no name" do
    user = users(:one)
    assert_nil user.name

    ExtractFirstNameJob.perform_now(user.id)

    user.reload
    assert_nil user.first_name_extracted
  end

  test "sanitizes long responses from LLM" do
    user = users(:verified_user)

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      "content" => [{ "type" => "text", "text" => "This is a very long response that shouldn't be a first name because it's clearly an explanation" }]
    })

    ExtractFirstNameJob.perform_now(user.id)

    user.reload
    # Falls back to simple split when response is too long
    assert_equal "Verified", user.first_name_extracted
  end

  test "uses critical queue" do
    assert_equal "realtime", ExtractFirstNameJob.new.queue_name
    assert_equal Priority::User::Waiting, ExtractFirstNameJob.priority
  end
end
