require "test_helper"

class ConversationIntelligenceExtractorTest < ActiveSupport::TestCase
  setup do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

    @user = users(:regular_user)
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(
      status: "applied",
      applied_at: Time.current,
      membership_version: Membership::VERSION_CONVERSATIONAL,
      extracted_profile_data: {}
    )

    @user.applicant_screening&.destroy
    @user.reload
    @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 72,
      profile_snapshot: {}
    )

    # Set up conversation
    @sent_email = UserEmail.create!(
      user: @user,
      email_type: "outreach",
      outreach_step: "step_1",
      status: "sent",
      generated_body: "What issues matter to you in the Bay Area?"
    )
    @user.membership.update_columns(outreach_conversation_id: @sent_email.conversation_id)

    UserReply.create!(
      user: @user,
      user_email: @sent_email,
      raw_body: "I'm a software engineer in Oakland. I grew up in Fremont. Housing permitting is completely broken here.",
      conversation_id: @sent_email.conversation_id
    )
  end

  test "extracts profile data from conversation" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "extract_profile_data",
        input: {
          extracted_fields: {
            "occupation" => "Software engineer",
            "location" => "Oakland",
            "grew_up" => "Fremont",
            "most_broken" => "Housing permitting is completely broken",
            "civic_issues" => "Housing"
          }
        }
      }],
      usage: { input_tokens: 1000, output_tokens: 200 }
    })

    ConversationIntelligenceExtractor.new(@user).extract!

    @user.membership.reload
    epd = @user.membership.extracted_profile_data
    assert_equal "Software engineer", epd["occupation"]["value"]
    assert_equal "medium", epd["occupation"]["confidence"]
    assert epd["occupation"]["extracted_at"].present?
    assert_equal "Oakland", epd["location"]["value"]
    assert_equal "Fremont", epd["grew_up"]["value"]
    assert_equal "Housing permitting is completely broken", epd["most_broken"]["value"]
  end

  test "merges with existing extracted data" do
    # Existing data in rich format
    @user.membership.update!(extracted_profile_data: {
      "why_join" => { "value" => "Existing reason", "confidence" => "medium", "extracted_at" => "2025-01-01T00:00:00Z" }
    })

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "extract_profile_data",
        input: {
          extracted_fields: { "occupation" => "Engineer" }
        }
      }],
      usage: { input_tokens: 500, output_tokens: 100 }
    })

    ConversationIntelligenceExtractor.new(@user).extract!

    @user.membership.reload
    epd = @user.membership.extracted_profile_data
    assert_equal "Existing reason", epd["why_join"]["value"]
    assert_equal "Engineer", epd["occupation"]["value"]
  end

  test "skips blank extracted fields" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "extract_profile_data",
        input: {
          extracted_fields: {
            "occupation" => "Engineer",
            "location" => "",
            "grew_up" => nil
          }
        }
      }],
      usage: { input_tokens: 500, output_tokens: 100 }
    })

    ConversationIntelligenceExtractor.new(@user).extract!

    @user.membership.reload
    epd = @user.membership.extracted_profile_data
    assert_equal "Engineer", epd["occupation"]["value"]
    assert_nil epd["location"]
    assert_nil epd["grew_up"]
  end

  test "handles LLM error gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API error")

    result = ConversationIntelligenceExtractor.new(@user).extract!

    # call_email_llm catches the error and returns {error: ...}
    # extract! sees no extracted_fields and doesn't update membership
    @user.membership.reload
    assert_equal({}, @user.membership.extracted_profile_data)
  end

  test "extracts conversation_tone for hostile reply" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "extract_profile_data",
        input: {
          extracted_fields: {
            "conversation_tone" => "Hostile and abusive. Used profanity directed at the sender."
          }
        }
      }],
      usage: { input_tokens: 500, output_tokens: 100 }
    })

    ConversationIntelligenceExtractor.new(@user).extract!

    @user.membership.reload
    epd = @user.membership.extracted_profile_data
    assert_equal "Hostile and abusive. Used profanity directed at the sender.", epd["conversation_tone"]["value"]
  end

  test "conversation_tone is in EXTRACTABLE_FIELDS but not CIVIC_FIELDS" do
    assert_includes ConversationIntelligenceExtractor::EXTRACTABLE_FIELDS, "conversation_tone"
    assert_not_includes ConversationIntelligenceExtractor::CIVIC_FIELDS, "conversation_tone"
  end

  test "skips if no conversation" do
    @user.membership.update_columns(outreach_conversation_id: nil)

    result = ConversationIntelligenceExtractor.new(@user).extract!

    assert_nil result
  end
end
