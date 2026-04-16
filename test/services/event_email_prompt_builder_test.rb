require "test_helper"

class EventEmailPromptBuilderTest < ActiveSupport::TestCase
  setup do
    @base_context = {
      first_name: "Alice",
      full_name: "Alice Johnson",
      email: "alice@example.com",
      membership_status_context: "Active member since January 2025",
      city: "San Francisco",
      state: "CA",
      event_name: "Bay Area Housing Summit",
      event_date: "March 15, 2026",
      event_location: "City Hall, San Francisco",
      event_description: "A gathering of housing advocates and policymakers",
      rsvp_status: "invited"
    }

    @context_with_positions = @base_context.merge(
      issue_positions: [
        { "issue" => "Housing", "stance" => "Pro-YIMBY", "reasoning" => "We need more supply" },
        { "issue" => "Transit", "stance" => "Expand BART" }
      ]
    )

    @context_with_essays = @base_context.merge(
      essays: {
        why_civic_engagement: "I want to help build more housing in SF",
        biggest_issue: "The permitting process is broken"
      }
    )

    @context_with_memories = @base_context.merge(
      memories: [
        "Works at a housing nonprofit",
        "Attended the March town hall"
      ]
    )

    @context_with_politicians = @base_context.merge(
      admired_politicians: [
        { "name" => "Scott Wiener", "reasons" => "Housing bills" },
        { "name" => "London Breed" }
      ]
    )

    @ysm_context = @base_context.merge(
      rsvp_status: "confirmed",
      meeting_group_members: [
        { name: "Bob Smith", bio: "Housing developer in Oakland" },
        { name: "Carol Lee", bio: "Transit planner at SFMTA" }
      ],
      meeting_group_name: "Housing Builders",
      connection_theme: "All passionate about Bay Area housing",
      meeting_area: "Main Hall - Table 3",
      talking_points: ["Housing supply crisis", "Permitting reform", "Community engagement"]
    )
  end

  # ============================================
  # 1. build returns correct structure
  # ============================================

  test "build returns hash with system, user_message, and tool keys" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite"
    ).build

    assert_kind_of Hash, result
    assert result.key?(:system), "Expected :system key"
    assert result.key?(:user_message), "Expected :user_message key"
    assert result.key?(:tool), "Expected :tool key"
    assert_kind_of String, result[:system]
    assert_kind_of String, result[:user_message]
    assert_kind_of Hash, result[:tool]
  end

  # ============================================
  # 2. system prompt includes identity section
  # ============================================

  test "system prompt includes identity section" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite"
    ).build

    assert_includes result[:system], "Garry Tan writing a personal email"
    assert_includes result[:system], "Garry's List"
    assert_includes result[:system], "Gmail"
  end

  # ============================================
  # 3. system prompt has initial_invite type section
  # ============================================

  test "system prompt includes initial_invite type section" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite"
    ).build

    assert_includes result[:system], "Event Invitation"
    assert_includes result[:system], "personally inviting"
    assert_includes result[:system], "60-120 words"
  end

  # ============================================
  # 4. system prompt has follow_up type section
  # ============================================

  test "system prompt includes follow_up type section" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "follow_up"
    ).build

    assert_includes result[:system], "Follow-up"
    assert_includes result[:system], "hasn't responded yet"
    assert_includes result[:system], "40-80 words"
    refute_includes result[:system], "Event Invitation"
  end

  # ============================================
  # 4a. ticketed events swap RSVP-button wording for ticket-link wording
  # ============================================

  test "initial_invite for ticketed event tells LLM about ticket link, not RSVP button" do
    ctx = @base_context.merge(ticketed: true)
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "initial_invite"
    ).build

    assert_includes result[:system], "ticket link is added automatically"
    assert_includes result[:system], "no button for ticketed events"
    refute_includes result[:system], "RSVP button is added automatically"
  end

  test "initial_invite for free event still references RSVP button" do
    ctx = @base_context.merge(ticketed: false)
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "initial_invite"
    ).build

    assert_includes result[:system], "RSVP button is added automatically"
    refute_includes result[:system], "ticket link is added automatically"
  end

  test "follow_up for ticketed event tells LLM about ticket link, not RSVP button" do
    ctx = @base_context.merge(ticketed: true)
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "follow_up"
    ).build

    assert_includes result[:system], "ticket link"
    assert_includes result[:system], "no button for ticketed events"
    refute_includes result[:system], "adds an RSVP button automatically"
  end

  test "save_the_date member for ticketed event tells LLM link is already there, not coming soon" do
    ctx = @base_context.merge(ticketed: true, is_member: true)
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "save_the_date"
    ).build

    assert_includes result[:system], "ticket link is added automatically"
    assert_includes result[:system], "coming soon"
    assert_includes result[:system], "no button for ticketed events"
    refute_includes result[:system], "No RSVP button will be added"
  end

  test "save_the_date non-member for ticketed event tells LLM link is already there" do
    ctx = @base_context.merge(ticketed: true, is_member: false)
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "save_the_date"
    ).build

    assert_includes result[:system], "ticket link is added automatically"
    refute_includes result[:system], "No RSVP button will be added"
  end

  test "save_the_date for free event still says No RSVP button will be added" do
    ctx = @base_context.merge(ticketed: false, is_member: true)
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "save_the_date"
    ).build

    assert_includes result[:system], "No RSVP button will be added"
    refute_includes result[:system], "ticket link is added automatically"
  end

  # ============================================
  # 5. system prompt has you_should_meet type section
  # ============================================

  test "system prompt includes you_should_meet type section" do
    result = EventEmailPromptBuilder.new(
      user_context: @ysm_context,
      email_type: "you_should_meet"
    ).build

    assert_includes result[:system], "You Should Meet"
    assert_includes result[:system], "intro paragraph only"
    assert_includes result[:system], "40-80 words"
    refute_includes result[:system], "Event Invitation"
    refute_includes result[:system], "Follow-up (Haven't RSVP'd)"
  end

  # ============================================
  # 6. system prompt includes voice section
  # ============================================

  test "system prompt includes voice section from GarryVoiceConcern" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite"
    ).build

    # email_voice_section content from GarryVoiceConcern
    assert_includes result[:system], "## Voice"
    assert_includes result[:system], "Gmail"
    assert_includes result[:system], "Em dashes"
    assert_includes result[:system], "Do this:"
    assert_includes result[:system], "Never do this:"
  end

  # ============================================
  # 7. system prompt includes special_instructions when present
  # ============================================

  test "system prompt includes special_instructions when present" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite",
      special_instructions: "Mention the free food and parking"
    ).build

    assert_includes result[:system], "## Special Instructions"
    assert_includes result[:system], "Mention the free food and parking"
  end

  # ============================================
  # 8. system prompt omits special_instructions when nil
  # ============================================

  test "system prompt omits special_instructions when nil" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite",
      special_instructions: nil
    ).build

    refute_includes result[:system], "Special Instructions"
  end

  test "system prompt omits special_instructions when blank" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite",
      special_instructions: ""
    ).build

    refute_includes result[:system], "Special Instructions"
  end

  # ============================================
  # 9. user message includes user name and event details
  # ============================================

  test "user message includes user name and event details" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite"
    ).build

    msg = result[:user_message]
    assert_includes msg, "Alice (Alice Johnson)"
    assert_includes msg, "alice@example.com"
    assert_includes msg, "Active member since January 2025"
    assert_includes msg, "San Francisco, CA"
    assert_includes msg, "Bay Area Housing Summit"
    assert_includes msg, "March 15, 2026"
    assert_includes msg, "City Hall, San Francisco"
    assert_includes msg, "A gathering of housing advocates and policymakers"
    assert_includes msg, "RSVP Status: invited"
  end

  test "user message omits city when not present" do
    ctx = @base_context.except(:city, :state)
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "initial_invite"
    ).build

    refute_includes result[:user_message], "City:"
  end

  test "user message omits optional event fields when nil" do
    ctx = @base_context.except(:event_date, :event_location, :event_description)
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "initial_invite"
    ).build

    msg = result[:user_message]
    refute_includes msg, "Date:"
    refute_includes msg, "Location:"
    refute_includes msg, "Description:"
    # Event name and RSVP should still be there
    assert_includes msg, "Bay Area Housing Summit"
    assert_includes msg, "RSVP Status: invited"
  end

  # ============================================
  # 10. user message includes issue_positions when present
  # ============================================

  test "user message includes issue_positions when present" do
    result = EventEmailPromptBuilder.new(
      user_context: @context_with_positions,
      email_type: "initial_invite"
    ).build

    msg = result[:user_message]
    assert_includes msg, "Their interests & positions"
    assert_includes msg, "Housing: Pro-YIMBY (We need more supply)"
    assert_includes msg, "Transit: Expand BART"
  end

  # ============================================
  # 11. user message omits issue_positions when absent
  # ============================================

  test "user message omits issue_positions when absent" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite"
    ).build

    refute_includes result[:user_message], "Their interests & positions"
  end

  test "user message omits issue_positions when empty array" do
    ctx = @base_context.merge(issue_positions: [])
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "initial_invite"
    ).build

    refute_includes result[:user_message], "Their interests & positions"
  end

  # ============================================
  # 12. user message includes essays when present
  # ============================================

  test "user message includes essays when present" do
    result = EventEmailPromptBuilder.new(
      user_context: @context_with_essays,
      email_type: "initial_invite"
    ).build

    msg = result[:user_message]
    assert_includes msg, "What they said in their application"
    assert_includes msg, "I want to help build more housing in SF"
    assert_includes msg, "The permitting process is broken"
  end

  test "user message omits essays when absent" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite"
    ).build

    refute_includes result[:user_message], "What they said in their application"
  end

  test "user message omits essays when empty hash" do
    ctx = @base_context.merge(essays: {})
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "initial_invite"
    ).build

    refute_includes result[:user_message], "What they said in their application"
  end

  # ============================================
  # 13. user message includes meeting_group_members for YSM
  # ============================================

  test "user message includes meeting group for you_should_meet" do
    result = EventEmailPromptBuilder.new(
      user_context: @ysm_context,
      email_type: "you_should_meet"
    ).build

    msg = result[:user_message]
    assert_includes msg, "## People they'll meet"
    assert_includes msg, "Group: Housing Builders"
    assert_includes msg, "Connection theme: All passionate about Bay Area housing"
    assert_includes msg, "Meeting area: Main Hall - Table 3"
    assert_includes msg, "Bob Smith: Housing developer in Oakland"
    assert_includes msg, "Carol Lee: Transit planner at SFMTA"
  end

  test "user message includes talking points for you_should_meet" do
    result = EventEmailPromptBuilder.new(
      user_context: @ysm_context,
      email_type: "you_should_meet"
    ).build

    msg = result[:user_message]
    assert_includes msg, "### Talking points"
    assert_includes msg, "Housing supply crisis"
    assert_includes msg, "Permitting reform"
    assert_includes msg, "Community engagement"
  end

  test "user message handles talking_points as JSON string" do
    ctx = @ysm_context.merge(talking_points: '["Point A","Point B"]')
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "you_should_meet"
    ).build

    msg = result[:user_message]
    assert_includes msg, "Point A"
    assert_includes msg, "Point B"
  end

  # ============================================
  # 14. user message omits meeting_group for non-YSM
  # ============================================

  test "user message omits meeting group for initial_invite even if context has members" do
    ctx = @base_context.merge(
      meeting_group_members: [
        { name: "Bob Smith", bio: "Housing developer" }
      ],
      meeting_group_name: "Builders"
    )

    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "initial_invite"
    ).build

    refute_includes result[:user_message], "People they'll meet"
    refute_includes result[:user_message], "Group: Builders"
  end

  test "user message omits meeting group for follow_up even if context has members" do
    ctx = @base_context.merge(
      meeting_group_members: [
        { name: "Bob Smith", bio: "Housing developer" }
      ]
    )

    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "follow_up"
    ).build

    refute_includes result[:user_message], "People they'll meet"
  end

  # ============================================
  # 15. tool definition has correct schema
  # ============================================

  test "tool definition has correct name and required fields" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite"
    ).build

    tool = result[:tool]
    assert_equal "write_event_email", tool[:name]
    assert_equal "object", tool[:input_schema][:type]

    properties = tool[:input_schema][:properties]
    assert properties.key?(:subject), "Expected :subject in tool properties"
    assert properties.key?(:body), "Expected :body in tool properties"
    assert properties.key?(:personal_references), "Expected :personal_references in tool properties"

    required = tool[:input_schema][:required]
    assert_includes required, "subject"
    assert_includes required, "body"
    assert_includes required, "personal_references"
  end

  test "tool definition personal_references has nested properties" do
    tool = EventEmailPromptBuilder::TOOL_DEFINITION
    refs = tool[:input_schema][:properties][:personal_references]

    assert_equal "object", refs[:type]
    assert refs[:properties].key?(:essay_references)
    assert refs[:properties].key?(:memory_references)
    assert refs[:properties].key?(:connection_theme)
    assert_equal "array", refs[:properties][:essay_references][:type]
    assert_equal "array", refs[:properties][:memory_references][:type]
    assert_equal "string", refs[:properties][:connection_theme][:type]
  end

  # ============================================
  # 16. format section includes sign-off instructions
  # ============================================

  test "format section includes sign-off instructions for save_the_date" do
    # initial_invite and follow_up no longer include -Garry in the prompt
    # because the block template renders the signature. Other email types
    # (save_the_date, you_should_meet, waitlist_invite) keep the sign-off.
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "save_the_date"
    ).build

    assert_includes result[:system], "-Garry"
    assert_includes result[:system], "Founder, garryslist.org"
    assert_includes result[:system], "Plain text only"
    assert_includes result[:system], "NO em dashes"
  end

  # ============================================
  # Additional edge cases
  # ============================================

  test "user message includes admired_politicians when present" do
    result = EventEmailPromptBuilder.new(
      user_context: @context_with_politicians,
      email_type: "initial_invite"
    ).build

    msg = result[:user_message]
    assert_includes msg, "Politicians they admire"
    assert_includes msg, "Scott Wiener: Housing bills"
    assert_includes msg, "London Breed"
  end

  test "user message includes memories when present" do
    result = EventEmailPromptBuilder.new(
      user_context: @context_with_memories,
      email_type: "initial_invite"
    ).build

    msg = result[:user_message]
    assert_includes msg, "What we know from chat"
    assert_includes msg, "Works at a housing nonprofit"
    assert_includes msg, "Attended the March town hall"
  end

  test "user message omits memories when absent" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite"
    ).build

    refute_includes result[:user_message], "What we know from chat"
  end

  test "TOOL_DEFINITION is frozen" do
    assert EventEmailPromptBuilder::TOOL_DEFINITION.frozen?
  end

  # ============================================
  # 17. save_the_date member variant
  # ============================================

  test "save_the_date member variant includes profile reference instructions" do
    ctx = @base_context.merge(is_member: true, membership_status: "active")
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "save_the_date"
    ).build

    assert_includes result[:system], "Save the Date (Member)"
    assert_includes result[:system], "save-the-date announcement"
    assert_includes result[:system], "60-100 words"
    refute_includes result[:system], "not yet a member"
  end

  # ============================================
  # 18. save_the_date non-member variant
  # ============================================

  test "save_the_date non-member variant includes not yet a member context" do
    ctx = @base_context.merge(is_member: false, membership_status: "draft")
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "save_the_date"
    ).build

    assert_includes result[:system], "Save the Date (Non-Member)"
    assert_includes result[:system], "not yet a member"
    assert_includes result[:system], "do NOT include application links"
    assert_includes result[:system], "60-100 words"
  end

  # ============================================
  # 19. save_the_date variants exclude RSVP/early access language
  # ============================================

  test "save_the_date member variant instructs to exclude RSVP and early access language" do
    ctx = @base_context.merge(is_member: true, membership_status: "active")
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "save_the_date"
    ).build

    # Prompt instructs the LLM to NOT include these — verify the instruction exists
    assert_includes result[:system], "Do NOT include RSVP language"
    assert_includes result[:system], "early access"
  end

  test "save_the_date non-member variant instructs to exclude RSVP and early access language" do
    ctx = @base_context.merge(is_member: false, membership_status: "applied")
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "save_the_date"
    ).build

    assert_includes result[:system], "Do NOT include RSVP language"
    assert_includes result[:system], "early access"
  end

  # ============================================
  # 20. identity section context-awareness
  # ============================================

  test "identity section says someone interested in for non-members" do
    ctx = @base_context.merge(is_member: false)
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "save_the_date"
    ).build

    assert_includes result[:system], "someone interested in Garry's List"
    refute_includes result[:system], "a member of Garry's List"
  end

  test "identity section says a member of for members" do
    ctx = @base_context.merge(is_member: true)
    result = EventEmailPromptBuilder.new(
      user_context: ctx,
      email_type: "initial_invite"
    ).build

    assert_includes result[:system], "a member of Garry's List"
    refute_includes result[:system], "someone interested in Garry's List"
  end

  # ============================================
  # 21. block builder: greeting + sign-off removed
  # ============================================

  test "initial_invite format section omits -Garry sign-off" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "initial_invite"
    ).build

    refute_includes result[:system], "-Garry"
    assert_includes result[:system], "Do NOT open with a greeting"
    assert_includes result[:system], "Do NOT sign off"
  end

  test "follow_up format section omits -Garry sign-off" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context,
      email_type: "follow_up"
    ).build

    refute_includes result[:system], "-Garry"
    assert_includes result[:system], "Do NOT sign off"
  end

  test "you_should_meet format section still includes -Garry sign-off" do
    result = EventEmailPromptBuilder.new(
      user_context: @base_context.merge(meeting_group_members: [{ name: "X", bio: "y" }]),
      email_type: "you_should_meet"
    ).build

    assert_includes result[:system], "-Garry"
    assert_includes result[:system], "Founder, garryslist.org"
  end
end
