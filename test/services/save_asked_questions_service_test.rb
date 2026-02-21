require "test_helper"

class SaveAskedQuestionsServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @email = UserEmail.create!(
      user: @user,
      email_type: "response",
      status: "generated",
      generated_body: "What neighborhood are you in? What issue got you fired up?\n\n-Garry"
    )
  end

  test "extracts questions and creates memories" do
    mock_response = {
      content: '["what neighborhood they live in", "what issue got them fired up"]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 2 do
      SaveAskedQuestionsService.new(@email).extract!
    end

    memories = @user.memories.where(source_context: "email_response:#{@email.id}").order(:created_at)
    assert_equal "Asked about what neighborhood they live in", memories.first.content
    assert_equal "behavior", memories.first.category
    assert_equal 80, memories.first.confidence
  end

  test "handles empty response" do
    mock_response = { content: "[]" }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_no_difference "UserMemory.count" do
      SaveAskedQuestionsService.new(@email).extract!
    end
  end

  test "handles malformed JSON" do
    mock_response = { content: "No questions found here." }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_no_difference "UserMemory.count" do
      SaveAskedQuestionsService.new(@email).extract!
    end
  end

  test "skips when no user" do
    @email.update!(user: nil)

    result = SaveAskedQuestionsService.new(@email).extract!
    assert_equal [], result
  end

  test "skips when no generated_body" do
    @email.update!(generated_body: nil)

    result = SaveAskedQuestionsService.new(@email).extract!
    assert_equal [], result
  end

  test "filters out non-string topics" do
    mock_response = {
      content: '["what neighborhood they live in", 42, null, {"bad": "object"}, "what issue matters"]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 2 do
      SaveAskedQuestionsService.new(@email).extract!
    end
  end

  test "uses final_body when present" do
    @email.update!(final_body: "Actually, where do you live?\n\n-Garry")

    # Verify the service reads final_body (via @email.body) not generated_body
    assert_equal "Actually, where do you live?\n\n-Garry", @email.body

    mock_response = { content: '["where they live"]' }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    assert_difference "UserMemory.count", 1 do
      SaveAskedQuestionsService.new(@email).extract!
    end
  end
end
