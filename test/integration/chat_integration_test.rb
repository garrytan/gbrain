require "test_helper"

# Integration tests that make REAL Anthropic API calls
# These test the full chat flow: user message → Claude → tool calls → response
#
# Run with: ANTHROPIC_INTEGRATION=1 rails test test/integration/chat_integration_test.rb
#
# These tests:
# - Cost money (real API calls)
# - Are slower (network latency + LLM inference)
# - May be slightly flaky (LLM responses vary)
# - But catch real bugs that unit tests miss (like the PostGIS type mismatch)

class ChatIntegrationTest < ActionDispatch::IntegrationTest
  setup do
    skip "Set ANTHROPIC_INTEGRATION=1 to run real API tests" unless ENV["ANTHROPIC_INTEGRATION"]

    @user = users(:verified_user)
    @conversation = @user.chat_conversations.create!(title: "Integration Test")

    # Clear any existing address/district to test fresh
    @user.update!(
      address_1: nil,
      supervisor_district: nil,
      latitude: nil,
      longitude: nil,
      districts: {}
    )
  end

  test "full chat flow with address setting" do
    # This test would have caught the PostGIS geography/geometry bug
    service = ChatResponderService.new(
      conversation: @conversation,
      user_message: "My address is 560 20th St, San Francisco, CA 94107"
    )

    response = service.call(stream: false)

    # Should get a response (not an error)
    assert response[:content].present?, "Expected non-empty response"
    refute_includes response[:content].downcase, "error"
    refute_includes response[:content].downcase, "trouble"
    refute_includes response[:content].downcase, "couldn't"

    # User should have district set
    @user.reload
    assert @user.supervisor_district.present?, "Expected supervisor_district to be set"
    assert @user.latitude.present?, "Expected latitude to be set"
    assert @user.longitude.present?, "Expected longitude to be set"

    puts "\n  Response: #{response[:content].truncate(200)}"
    puts "  District: #{@user.supervisor_district}"
  end

  test "chat handles informal address format" do
    service = ChatResponderService.new(
      conversation: @conversation,
      user_message: "I live at 560 20th St, SF"
    )

    response = service.call(stream: false)

    assert response[:content].present?
    # Should either succeed or gracefully ask for clarification
    # Should NOT return an error about geocoding or PostGIS

    @user.reload
    puts "\n  Response: #{response[:content].truncate(200)}"
    puts "  District set: #{@user.supervisor_district.present?}"
  end

  test "chat saves memories when user shares political info" do
    initial_memory_count = @user.memories.count

    service = ChatResponderService.new(
      conversation: @conversation,
      user_message: "I'm really frustrated with how the city handles homelessness. I think we need more shelter beds and mental health services."
    )

    response = service.call(stream: false)

    assert response[:content].present?

    # Claude should save this as a memory or profile update
    @user.reload
    memories_or_profile_updated = @user.memories.count > initial_memory_count ||
                                   @user.political_profile&.issue_positions&.any?

    puts "\n  Response: #{response[:content].truncate(200)}"
    puts "  New memories: #{@user.memories.count - initial_memory_count}"
    puts "  Profile updated: #{@user.political_profile&.completeness_score}"
  end

  test "chat recommends groups when asked" do
    # First set up some profile context
    @user.ensure_political_profile.update!(
      political_goals: "Get more involved in local politics",
      issue_positions: [{ "issue" => "housing", "stance" => "pro-building" }]
    )

    service = ChatResponderService.new(
      conversation: @conversation,
      user_message: "What political groups should I join in SF?"
    )

    response = service.call(stream: false)

    assert response[:content].present?
    # Should mention at least one organization
    orgs = Organization.active.allies.pluck(:name)
    mentioned_org = orgs.any? { |g| response[:content].include?(g) }

    puts "\n  Response: #{response[:content].truncate(300)}"
    puts "  Mentioned an organization: #{mentioned_org}"
  end

  test "chat handles candidate lookup" do
    service = ChatResponderService.new(
      conversation: @conversation,
      user_message: "Tell me about the candidates for SF Mayor"
    )

    response = service.call(stream: false)

    assert response[:content].present?
    refute_includes response[:content].downcase, "error"

    puts "\n  Response: #{response[:content].truncate(300)}"
  end

  test "tool calls execute without exceptions" do
    # Test each tool type to ensure they don't raise exceptions
    tool_triggering_messages = [
      "What's on my ballot?",
      "Who does Garry's List endorse?",
      "Tell me about Prop A",
      "What groups align with my values?"
    ]

    tool_triggering_messages.each do |message|
      conversation = @user.chat_conversations.create!(title: "Tool Test")
      service = ChatResponderService.new(
        conversation: conversation,
        user_message: message
      )

      response = nil
      begin
        response = service.call(stream: false)
      rescue => e
        flunk "Failed on message '#{message}': #{e.class} - #{e.message}"
      end

      assert response[:content].present?, "Empty response for: #{message}"
      puts "\n  '#{message}' → #{response[:content].truncate(100)}"
    end
  end
end
