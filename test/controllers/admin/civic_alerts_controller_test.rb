require "test_helper"

class Admin::CivicAlertsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
    @meeting = meetings(:scheduled_meeting)
  end

  test "index renders successfully" do
    get admin_civic_alerts_path
    assert_response :success
  end

  test "index shows alerts grouped by meeting" do
    CivicAlert.create!(meeting: @meeting, headline: "Vote on Rent Control", score: 85, summary: "Big deal")
    CivicAlert.create!(meeting: @meeting, headline: "Budget Transfer", score: 60, summary: "Notable")

    get admin_civic_alerts_path
    assert_response :success
    assert_select "div", /Vote on Rent Control/
    assert_select "div", /Budget Transfer/
  end

  test "index excludes dismissed alerts" do
    CivicAlert.create!(meeting: @meeting, headline: "Visible Alert", dismissed: false)
    CivicAlert.create!(meeting: @meeting, headline: "Dismissed Alert", dismissed: true)

    get admin_civic_alerts_path
    assert_response :success
    assert_select "div", /Visible Alert/
    assert_select "div", { text: /Dismissed Alert/, count: 0 }
  end

  test "index filters by jurisdiction" do
    sf_jurisdiction = @meeting.office&.jurisdiction || jurisdictions(:san_francisco)

    # Create a meeting with an office linked to the jurisdiction
    office = Office.find_or_create_by!(slug: "test-civic-office") do |o|
      o.title = "Test Commission"
      o.jurisdiction = sf_jurisdiction
      o.meeting_ingestion_sources = { transcript: { type: "granicus", view_id: 99, base_url: "https://sanfrancisco.granicus.com" } }
    end
    meeting = Meeting.create!(title: "Test Meeting", status: "scheduled", office: office, starts_at: 1.day.from_now, metadata: {})
    CivicAlert.create!(meeting: meeting, headline: "SF Alert", score: 80)

    get admin_civic_alerts_path(jurisdiction_id: sf_jurisdiction.id)
    assert_response :success
    assert_select "div", /SF Alert/
  end

  test "index shows empty state when no alerts" do
    get admin_civic_alerts_path
    assert_response :success
    assert_select "p", /No civic alerts yet/
  end

  test "index requires admin auth" do
    reset!  # clear session
    get admin_civic_alerts_path
    assert_response :redirect
  end
end
