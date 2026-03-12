require "test_helper"

class ChatTools::ApplicationQueueToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @member = users(:verified_user)
    @admin_tool = ChatTools::ApplicationQueueTool.new(user: @admin)
    @member_tool = ChatTools::ApplicationQueueTool.new(user: @member)
  end

  # ─────────────────────────────────────────────────────────
  # Admin Gate
  # ─────────────────────────────────────────────────────────

  test "non-admin user gets rejected" do
    result = @member_tool.call({})
    assert_includes result, "only available to admin"
  end

  test "admin user can use the tool" do
    result = @admin_tool.call({})
    refute_includes result, "only available to admin"
    assert_includes result, "Application Queue"
  end

  # ─────────────────────────────────────────────────────────
  # Queue Counts
  # ─────────────────────────────────────────────────────────

  test "counts table includes all statuses" do
    result = @admin_tool.call({})
    assert_includes result, "Applied (pending review)"
    assert_includes result, "Approved (welcome email stage)"
    assert_includes result, "Rejected"
    assert_includes result, "Skipped"
    assert_includes result, "Active members"
  end

  test "counts reflect fixture data" do
    # Fixtures have applicant_user and applicant_user_two with status: applied
    applied_count = Membership.where(status: "applied").count
    assert applied_count >= 2, "Expected at least 2 applied memberships in fixtures"

    result = @admin_tool.call({})
    assert_includes result, "| Applied (pending review) | #{applied_count} |"
  end

  # ─────────────────────────────────────────────────────────
  # Recent Applicants
  # ─────────────────────────────────────────────────────────

  test "recent applicants shown with names" do
    result = @admin_tool.call({})
    assert_includes result, "Recent Applicants"
    # applicant_user and applicant_user_two are in fixtures with status: applied
    assert_includes result, users(:applicant_user).name
  end

  test "recent applicants include screening score when present" do
    applicant = users(:applicant_user)
    screening = ApplicantScreening.create!(
      user: applicant,
      affinity_score: 85,
      screening_status: "completed"
    )

    result = @admin_tool.call({})
    assert_includes result, "85"
    assert_includes result, "approve"
  ensure
    screening&.destroy
  end

  test "recent applicants show dash when no screening" do
    result = @admin_tool.call({})
    # Applicant fixtures have no screening records — should show dashes
    assert_match(/\| .+ \| .+ \| — \| — \|/, result)
  end

  # ─────────────────────────────────────────────────────────
  # Zero State
  # ─────────────────────────────────────────────────────────

  test "no pending applications shows empty message" do
    # Temporarily clear all applied/approved memberships
    Membership.where(status: %w[applied approved]).update_all(status: "rejected")

    result = @admin_tool.call({})
    assert_includes result, "No pending applications"
  ensure
    # Restore — fixtures will be reloaded next test, but be safe in parallel workers
    Membership.where(user: users(:applicant_user)).update_all(status: "applied")
    Membership.where(user: users(:applicant_user_two)).update_all(status: "applied")
  end

  # ─────────────────────────────────────────────────────────
  # Review Link
  # ─────────────────────────────────────────────────────────

  test "always includes review queue link" do
    result = @admin_tool.call({})
    assert_includes result, "/admin/memberships/review"
  end

  # ─────────────────────────────────────────────────────────
  # Tool Definition
  # ─────────────────────────────────────────────────────────

  test "tool definition has correct name and schema" do
    defn = ChatTools::ApplicationQueueTool.to_tool_definition
    assert_equal "application_queue", defn[:name]
    assert_includes defn[:description], "ADMIN ONLY"
    assert_equal [], defn[:input_schema][:required]
  end
end
