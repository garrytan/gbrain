require "test_helper"

class ChatTools::ProposeMeetingTrackingToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @conversation = @admin.chat_conversations.create!
    @exa = mock("exa")
    ExaService.stubs(:new).returns(@exa)
  end

  def build_tool
    ChatTools::ProposeMeetingTrackingTool.new(user: @admin, conversation: @conversation)
  end

  test "creates PendingToolAction with correct proposal data" do
    @exa.stubs(:search).returns([])

    result = build_tool.call("body_name" => "Planning Commission", "jurisdiction" => "San Francisco")

    assert_instance_of PendingToolAction, result
    assert_equal "meeting_tracking", result.tool_name
    assert_equal "pending", result.status
    assert_equal @admin, result.user
    assert_equal @conversation, result.chat_conversation

    assert_equal "Planning Commission", result.proposal_data["office_title"]
    assert_equal "San Francisco", result.proposal_data["jurisdiction_name"]
    assert_equal "san-francisco-planning-commission", result.proposal_data["slug"]
  end

  test "preview_data has summary and changes" do
    @exa.stubs(:search).returns([])

    result = build_tool.call("body_name" => "Police Commission", "jurisdiction" => "San Francisco")

    assert result.preview_data["summary"].include?("Police Commission")
    assert result.preview_data["summary"].include?("San Francisco")

    changes = result.preview_data["changes"]
    assert_equal 2, changes.length
    assert_equal "FIND_OR_CREATE", changes[0]["action"]
    assert_equal "jurisdictions", changes[0]["table"]
    assert_equal "CREATE", changes[1]["action"]
    assert_equal "offices", changes[1]["table"]
  end

  test "detects Granicus transcript source from Exa results" do
    @exa.stubs(:search).returns(
      [{ title: "SF Planning Meetings", url: "https://sanfrancisco.granicus.com/ViewPublisher.php?view_id=20", published_date: nil }]
    )

    result = build_tool.call("body_name" => "Planning Commission", "jurisdiction" => "San Francisco")

    sources = result.proposal_data["meeting_ingestion_sources"]
    assert_equal "granicus", sources.dig("transcript", "type")
    assert_equal 20, sources.dig("transcript", "view_id")
  end

  test "handles no Granicus results gracefully" do
    @exa.stubs(:search).returns([])

    result = build_tool.call("body_name" => "City Council", "jurisdiction" => "Santa Monica")

    sources = result.proposal_data["meeting_ingestion_sources"]
    assert_equal({}, sources)
    assert result.preview_data["summary"].include?("none found")
  end

  test "returns error for non-admin users" do
    regular_user = users(:verified_user)
    tool = ChatTools::ProposeMeetingTrackingTool.new(user: regular_user)

    result = tool.call("body_name" => "Test", "jurisdiction" => "Test")
    assert_equal "This tool is only available to admin users.", result
  end

  test "returns message when Office already exists" do
    # Create an office whose slug matches what the tool would generate
    sf = jurisdictions(:san_francisco)
    Office.create!(title: "Test Existing Body", slug: "san-francisco-test-existing-body", jurisdiction: sf)
    @exa.stubs(:search).returns([])

    result = build_tool.call("body_name" => "Test Existing Body", "jurisdiction" => "San Francisco")
    assert_kind_of String, result
    assert result.include?("already exists")
  end

  test "returns error for blank body_name" do
    result = build_tool.call("body_name" => "", "jurisdiction" => "San Francisco")
    assert_equal "Please provide a body name.", result
  end

  test "returns error for blank jurisdiction" do
    result = build_tool.call("body_name" => "Test", "jurisdiction" => "")
    assert_equal "Please provide a jurisdiction.", result
  end

  test "handles Exa API error gracefully" do
    @exa.stubs(:search).raises(ExaService::Error.new("Rate limited"))

    result = build_tool.call("body_name" => "Test Commission", "jurisdiction" => "Test City")

    assert_instance_of PendingToolAction, result
    assert_equal({}, result.proposal_data["meeting_ingestion_sources"])
  end

  test "sets expiration to 1 hour" do
    @exa.stubs(:search).returns([])

    result = build_tool.call("body_name" => "Test", "jurisdiction" => "Test City")

    assert result.expires_at > 50.minutes.from_now
    assert result.expires_at < 70.minutes.from_now
  end

  test "confirmation_required? is true" do
    assert ChatTools::ProposeMeetingTrackingTool.confirmation_required?
  end

  test "executor creates Jurisdiction and Office from proposal data" do
    action = PendingToolAction.create!(
      chat_conversation: @conversation,
      user: @admin,
      tool_name: "meeting_tracking",
      proposal_data: {
        office_title: "Test Commission",
        jurisdiction_name: "Test City",
        slug: "test-city-test-commission",
        level: "municipal",
        meeting_ingestion_sources: { "transcript" => { "type" => "granicus", "view_id" => 99 } }
      },
      preview_data: { summary: "test", changes: [] },
      expires_at: 1.hour.from_now
    )

    result = PendingToolActionExecutor.execute!(action, confirmed_by: @admin)

    assert result.include?("Created Office")

    office = Office.find_by(slug: "test-city-test-commission")
    assert office.present?
    assert_equal "Test Commission", office.title
    assert_equal "Test City", office.jurisdiction.name
    assert_equal 99, office.meeting_ingestion_sources.dig("transcript", "view_id")
  end

  test "executor finds existing jurisdiction instead of duplicating" do
    existing = Jurisdiction.find_by(name: "San Francisco")

    action = PendingToolAction.create!(
      chat_conversation: @conversation,
      user: @admin,
      tool_name: "meeting_tracking",
      proposal_data: {
        office_title: "New Commission",
        jurisdiction_name: "San Francisco",
        slug: "san-francisco-new-commission",
        level: "municipal",
        meeting_ingestion_sources: {}
      },
      preview_data: { summary: "test", changes: [] },
      expires_at: 1.hour.from_now
    )

    assert_no_difference "Jurisdiction.count" do
      PendingToolActionExecutor.execute!(action, confirmed_by: @admin)
    end

    office = Office.find_by(slug: "san-francisco-new-commission")
    assert_equal existing, office.jurisdiction
  end
end
