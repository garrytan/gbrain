require "test_helper"

class Admin::MembershipsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    # Create a regular user with an applied membership
    @user = users(:regular_user)
    long_text = "a" * 140
    @membership = @user.create_membership!(
      status: "applied",
      location: "San Francisco, CA",
      civic_issues: "Housing",
      civic_engagement: "Voted",
      why_join: "I want to help",
      grew_up: long_text,
      civic_anger_story: long_text,
      most_broken: long_text,
      influential_leader: long_text,
      applied_at: Time.current
    )
  end

  # ============================================
  # Index
  # ============================================

  test "index shows applied memberships by default" do
    get admin_memberships_path
    assert_response :success
  end

  test "index filters by status param" do
    get admin_memberships_path(status: "active")
    assert_response :success
  end

  # ============================================
  # Show
  # ============================================

  test "show renders membership details" do
    get admin_membership_path(@membership)
    assert_response :success
  end

  # ============================================
  # Approve / Reject / Grant Lifetime
  # ============================================

  test "approve changes status to approved" do
    post approve_admin_membership_path(@membership)
    assert_redirected_to admin_memberships_path
    assert_equal "approved", @membership.reload.status
  end

  test "reject changes status to rejected" do
    post reject_admin_membership_path(@membership)
    assert_redirected_to admin_memberships_path
    assert_equal "rejected", @membership.reload.status
  end

  test "grant_lifetime activates with lifetime type" do
    @membership.approve!
    post grant_lifetime_admin_membership_path(@membership)
    assert_redirected_to admin_membership_path(@membership)
    @membership.reload
    assert_equal "active", @membership.status
    assert_equal "lifetime", @membership.membership_type
  end

  test "unapprove reverts approved to applied" do
    @membership.approve!
    assert_equal "approved", @membership.reload.status

    post unapprove_admin_membership_path(@membership)
    assert_redirected_to admin_membership_path(@membership)
    @membership.reload
    assert_equal "applied", @membership.status
    assert_nil @membership.approved_at
  end

  test "unapprove on non-approved membership redirects with alert" do
    assert_equal "applied", @membership.status

    post unapprove_admin_membership_path(@membership)
    assert_redirected_to admin_membership_path(@membership)
    assert_match(/cannot unapprove/i, flash[:alert])
    assert_equal "applied", @membership.reload.status
  end

  # ============================================
  # Resync X
  # ============================================

  test "resync_x clears X snapshot and runs screening inline" do
    screening = @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: { "x" => { "profile" => { "username" => "old" }, "tweets" => [] }, "linkedin" => { "name" => "Keep" } }
    )
    @user.social_connections.create!(provider: "x", uid: "123", username: "testuser", verified_at: Time.current)

    # Stub LLM for scoring step
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{ name: "score_applicant", input: { affinity_score: 42, reasoning: "Test", flags: [], recommendation: "approve" } }]
    })

    post resync_x_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "X data resynced successfully.", flash[:notice]

    screening.reload
    assert_equal "completed", screening.screening_status
    assert_not_nil screening.screened_at

    # LinkedIn data should be preserved
    assert_equal "Keep", screening.profile_snapshot.dig("linkedin", "name")

    # ProcessingRun should be created
    run = ProcessingRun.where(user: @user, job_type: "ApplicantScreeningJob").last
    assert_not_nil run
    assert_equal "complete", run.status
  end

  test "resync_x without screening record redirects with alert" do
    post resync_x_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No screening record exists.", flash[:alert]
  end

  test "resync_x without X connection redirects with alert" do
    @user.create_applicant_screening!(screening_status: "completed", profile_snapshot: {})

    post resync_x_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No X account connected.", flash[:alert]
  end

  # ============================================
  # Resync LinkedIn
  # ============================================

  test "resync_linkedin clears LinkedIn snapshot and runs screening inline" do
    screening = @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: { "x" => { "profile" => { "username" => "keep" } }, "linkedin" => { "name" => "Old Data" } }
    )
    @user.social_connections.create!(provider: "linkedin", uid: "li_123", username: "testuser", verified_at: Time.current)

    # Stub LLM for scoring step
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{ name: "score_applicant", input: { affinity_score: 42, reasoning: "Test", flags: [], recommendation: "approve" } }]
    })

    post resync_linkedin_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "LinkedIn data resynced successfully.", flash[:notice]

    screening.reload
    assert_equal "completed", screening.screening_status
    assert_not_nil screening.screened_at

    # X data should be preserved
    assert_equal "keep", screening.profile_snapshot.dig("x", "profile", "username")

    # ProcessingRun should be created
    run = ProcessingRun.where(user: @user, job_type: "ApplicantScreeningJob").last
    assert_not_nil run
    assert_equal "complete", run.status
  end

  test "resync_linkedin without screening record redirects with alert" do
    post resync_linkedin_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No screening record exists.", flash[:alert]
  end

  test "resync_linkedin without LinkedIn connection redirects with alert" do
    @user.create_applicant_screening!(screening_status: "completed", profile_snapshot: {})

    post resync_linkedin_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No LinkedIn account connected.", flash[:alert]
  end

  # ============================================
  # Resync with soft-deleted connections
  # ============================================

  test "resync_x with only disconnected X shows alert" do
    @user.create_applicant_screening!(screening_status: "completed", profile_snapshot: {})
    @user.social_connections.create!(
      provider: "x", uid: "123", username: "testuser",
      verified_at: Time.current, disconnected_at: 1.day.ago
    )

    post resync_x_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No X account connected.", flash[:alert]
  end

  test "resync_linkedin with only disconnected LinkedIn shows alert" do
    @user.create_applicant_screening!(screening_status: "completed", profile_snapshot: {})
    @user.social_connections.create!(
      provider: "linkedin", uid: "li_123", username: "testuser",
      verified_at: Time.current, disconnected_at: 1.day.ago
    )

    post resync_linkedin_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "No LinkedIn account connected.", flash[:alert]
  end

  test "resync_x succeeds when active X exists alongside disconnected X" do
    screening = @user.create_applicant_screening!(
      screening_status: "completed",
      profile_snapshot: { "x" => { "profile" => { "username" => "old" } } }
    )
    # Disconnected old connection
    @user.social_connections.create!(
      provider: "x", uid: "old_123", username: "old_user",
      verified_at: 1.week.ago, disconnected_at: 1.day.ago
    )
    # Active current connection
    @user.social_connections.create!(
      provider: "x", uid: "current_123", username: "current_user",
      verified_at: Time.current
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{ name: "score_applicant", input: { affinity_score: 42, reasoning: "Test", flags: [], recommendation: "approve" } }]
    })

    post resync_x_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_equal "X data resynced successfully.", flash[:notice]
  end

  # ============================================
  # LinkedIn profile display in show view
  # ============================================

  test "show displays CrustData enrichment with experience and education" do
    @user.create_applicant_screening!(
      screening_status: "completed",
      screened_at: Time.current,
      profile_snapshot: {
        "linkedin" => {
          "name" => "Jane Doe",
          "headline" => "VP Engineering at Acme",
          "summary" => "Building great products at scale",
          "location" => "San Francisco, CA",
          "email" => "jane@acme.com",
          "profile_picture_url" => "https://example.com/photo.jpg",
          "twitter_handle" => "janedoe",
          "num_of_connections" => 500,
          "skills" => ["Ruby", "Rails", "React"],
          "languages" => ["English", "Spanish"],
          "enrichment_strategy" => "profile_url",
          "strategies_tried" => [{ "strategy" => "profile_url", "input" => "https://linkedin.com/in/janedoe", "result" => "success" }],
          "current_employers" => [
            { "employee_title" => "VP Engineering", "employer_name" => "Acme", "start_date" => "2020-01-01T00:00:00+00:00", "end_date" => nil, "employee_description" => "Leading engineering" }
          ],
          "past_employers" => [
            { "employee_title" => "Senior Engineer", "employer_name" => "BigCo", "start_date" => "2015-06-01T00:00:00+00:00", "end_date" => "2019-12-01T00:00:00+00:00" }
          ],
          "education_background" => [
            { "institute_name" => "Stanford University", "degree_name" => "MS", "field_of_study" => "Computer Science" }
          ]
        }
      }
    )

    get admin_membership_path(@membership)
    assert_response :success

    assert_select "details summary", text: /LinkedIn profile/
    assert_select "details summary span", text: /CrustData \(profile_url\)/
    assert_select "img[src='https://example.com/photo.jpg']"
    assert_match "Jane Doe", response.body
    assert_match "VP Engineering at Acme", response.body
    assert_match "San Francisco, CA", response.body
    assert_match "jane@acme.com", response.body
    assert_match "Building great products at scale", response.body
    assert_match "@janedoe", response.body
    assert_match "500 connections", response.body
    assert_match "Ruby", response.body
    assert_match "English", response.body
    # CrustData employer format
    assert_match "VP Engineering", response.body
    assert_match "Acme", response.body
    assert_match "Senior Engineer", response.body
    assert_match "BigCo", response.body
    # CrustData education format
    assert_match "Stanford University", response.body
    assert_match "Computer Science", response.body
  end

  test "show displays OAuth fallback with limited data" do
    @user.create_applicant_screening!(
      screening_status: "completed",
      screened_at: Time.current,
      profile_snapshot: {
        "linkedin" => {
          "name" => "Garry Tan",
          "headline" => "President & CEO, Y Combinator",
          "email" => "me@garrytan.com",
          "picture" => "https://media.licdn.com/photo.jpg",
          "enrichment_strategy" => "oauth_fallback",
          "strategies_tried" => [
            { "strategy" => "email", "input" => "me@garrytan.com", "result" => "no_match" },
            { "strategy" => "profile_url", "input" => "https://linkedin.com/redirect/abc", "result" => "no_match" },
            { "strategy" => "oauth_fallback", "result" => "success" }
          ]
        }
      }
    )

    get admin_membership_path(@membership)
    assert_response :success

    assert_select "details summary span", text: /OAuth/
    assert_match "Garry Tan", response.body
    assert_match "President &amp; CEO, Y Combinator", response.body
    assert_match "me@garrytan.com", response.body
    # Per-strategy attempt details (in collapsed enrichment details)
    assert_match "email", response.body
    assert_match "oauth_fallback", response.body
    assert_match "&#10003;", response.body   # checkmark for success
    assert_match "&#10007;", response.body   # cross for no_match
  end

  test "show displays LinkedIn error with strategies tried" do
    @user.create_applicant_screening!(
      screening_status: "completed",
      screened_at: Time.current,
      profile_snapshot: {
        "linkedin" => {
          "error" => "All enrichment strategies failed",
          "strategies_tried" => [
            { "strategy" => "email", "input" => "test@gmail.com", "result" => "no_match" },
            { "strategy" => "profile_url", "input" => "https://linkedin.com/redirect/abc", "result" => "error", "error" => "Invalid LinkedIn URL format" },
            { "strategy" => "oauth_fallback", "result" => "no_data" }
          ]
        }
      }
    )

    get admin_membership_path(@membership)
    assert_response :success

    assert_match "All enrichment strategies failed", response.body
    # Per-strategy attempt details in error display
    assert_match "email", response.body
    assert_match "no match", response.body
    assert_match "profile_url", response.body
    assert_match "Invalid LinkedIn URL format", response.body
    assert_match "oauth_fallback", response.body
    assert_match "no_data", response.body
  end

  # ============================================
  # Review (JSON endpoint for React)
  # ============================================

  test "review returns JSON with applied memberships" do
    get review_admin_memberships_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    assert_kind_of Array, data
    assert data.any? { |m| m["id"] == @membership.id }

    first = data.first
    assert first.key?("user")
    assert first["user"].key?("name")
    assert first["user"].key?("email")
  end

  test "approve via JSON returns status" do
    post approve_admin_membership_path(@membership), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "approved", data["status"]
    assert_equal "approved", @membership.reload.status
  end

  test "reject via JSON returns status" do
    post reject_admin_membership_path(@membership), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "rejected", data["status"]
  end

  # ============================================
  # Regenerate Welcome
  # ============================================

  test "regenerate_welcome queues job" do
    assert_enqueued_with(job: WelcomeEmailGenerationJob) do
      post regenerate_welcome_admin_membership_path(@membership)
    end
    assert_redirected_to admin_membership_path(@membership)
  end

  test "approve with send_welcome sends welcome email" do
    welcome = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Hi there",
      generated_at: Time.current
    )

    post approve_admin_membership_path(@membership), params: { send_welcome: true }, as: :json
    assert_response :success

    welcome.reload
    assert_equal "sending", welcome.status
  end

  # ============================================
  # Auth: non-admin cannot access
  # ============================================

  test "non-admin user cannot access admin memberships" do
    sign_in_as(@user)

    get admin_memberships_path
    assert_redirected_to root_path
  end
end
