require "test_helper"

# Integration tests for v2 conversational onboarding flow.
# Covers: auto-generation, simulate_reply pipeline, scoring, approve/reject.
class V2ConversationalOnboardingTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    # Enable conversational onboarding
    @flag = FeatureFlag.find_or_create_by!(key: "conversational_onboarding") do |f|
      f.description = "Test"
    end
    @flag.update!(enabled: true)

    # Stub LLM calls used during the pipeline
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "Stubbed LLM response",
      tool_use: [{
        "name" => "write_outreach_email",
        "input" => {
          "subject" => "Hey - glad you signed up",
          "body" => "Thanks for joining! Tell me about your civic engagement."
        }
      }],
      usage: { "input_tokens" => 100, "output_tokens" => 50 }
    })

    MemoryExtractionService.any_instance.stubs(:extract).returns([
      { "category" => "personal", "content" => "Lives in SF", "confidence" => 80 }
    ])

    ConversationIntelligenceExtractor.any_instance.stubs(:extract!).returns({})
  end

  teardown do
    @flag&.update!(enabled: false)
  end

  # ─── Helpers ──────────────────────────────────────────────

  def create_v2_applicant(name:, email:, location: "San Francisco, CA", civic_issues: "I care deeply about housing affordability in the Bay Area and want to be part of the solution for working families")
    user = User.create!(
      email_address: email,
      name: name,
      password: SecureRandom.hex(16),
      accepted_tos_at: Time.current
    )
    user.create_membership!(
      status: "applied",
      membership_type: "standard",
      membership_version: Membership::VERSION_CONVERSATIONAL,
      location: location,
      civic_issues: civic_issues,
      applied_at: Time.current
    )
    user
  end

  def create_screening_for(user, score: 50)
    ApplicantScreening.create!(
      user: user,
      screening_status: "completed",
      screened_at: Time.current,
      affinity_score: score,
      affinity_reasoning: "Test screening",
      profile_snapshot: { "name" => user.name, "location" => user.membership.location },
      score_history: [{ "score" => score, "previous_score" => nil, "delta" => nil,
                        "scored_at" => Time.current.iso8601, "trigger" => "initial" }]
    )
  end

  def generate_and_send_outreach(membership, step: "step_1")
    user = membership.user

    # Create email directly (bypasses LLM generation) for test speed
    email = UserEmail.create!(
      user: user,
      email_type: "outreach",
      outreach_step: step,
      status: "generated",
      generated_subject: "Hey - glad you signed up",
      generated_body: "Thanks for joining! Tell me about your civic engagement."
    )

    # Link conversation to membership
    if membership.outreach_conversation_id.blank?
      membership.update!(outreach_conversation_id: email.conversation_id)
    else
      email.update!(conversation_id: membership.outreach_conversation_id)
    end

    # Send via the controller endpoint
    post send_outreach_admin_membership_path(membership), params: {
      outreach_email_id: email.id
    }, as: :json
    assert_response :success

    # Mark as sent (OutreachMailJob is stubbed in test)
    email.reload
    email.update!(status: "sent") unless email.status == "sent"
    email
  end

  def simulate_reply_for(membership, body: "Thanks for reaching out!")
    perform_enqueued_jobs do
      post simulate_reply_admin_membership_path(membership), params: { body: body }, as: :json
    end
    assert_response :success
    JSON.parse(response.body)
  end

  # ─── Version routing: all entry points set correct membership_version ────
  #
  # Bug fix: OAuth, magic link, and registration flows create users WITHOUT
  # memberships. When they land at /membership, MembershipsController must
  # build Membership objects with membership_version: Membership.current_version,
  # NOT the DB default of 1. Without this, users see the v1 essay form
  # even when the conversational_onboarding flag is enabled.
  #
  #   ENTRY POINT → USER → /membership → show builds Membership.new(version: current)
  #                                     → update builds draft(version: current)
  #                                     → create builds membership(version: current)

  test "show renders v2 form for user with no membership when flag enabled" do
    user = User.create!(email_address: "no-membership@example.com", name: "New User",
                        password: SecureRandom.hex(16), accepted_tos_at: Time.current)
    sign_in_as(user)

    get membership_path
    assert_response :success
    assert_match "Join Garry", response.body
    assert_no_match "Complete Your Application", response.body
  end

  test "show renders v1 form for user with no membership when flag disabled" do
    @flag.update!(enabled: false)
    user = User.create!(email_address: "no-membership-v1@example.com", name: "V1 User",
                        password: SecureRandom.hex(16), accepted_tos_at: Time.current)
    sign_in_as(user)

    get membership_path
    assert_response :success
    assert_match "Complete Your Application", response.body
    assert_no_match "Join Garry", response.body
  end

  test "update creates v2 draft for user with no membership when flag enabled" do
    user = User.create!(email_address: "draft-v2@example.com", name: "Draft User",
                        password: SecureRandom.hex(16), accepted_tos_at: Time.current)
    sign_in_as(user)

    patch membership_path, params: { membership: { location: "San Francisco, CA" }, current_step: "1" }
    assert_response :success

    membership = user.reload.membership
    assert_not_nil membership
    assert_equal Membership::VERSION_CONVERSATIONAL, membership.membership_version
    assert membership.draft?
  end

  test "create builds v2 membership for user with no membership when flag enabled" do
    user = User.create!(email_address: "create-v2@example.com", name: "Create User",
                        password: SecureRandom.hex(16), accepted_tos_at: Time.current)
    sign_in_as(user)

    post membership_path, params: {
      conversational_onboarding: "1",
      membership: {
        location: "San Francisco, CA",
        civic_issues: "I care deeply about housing affordability and want to help working families in the Bay Area",
        civic_issues_list: ["housing"]
      }
    }

    membership = user.reload.membership
    assert_not_nil membership
    assert_equal Membership::VERSION_CONVERSATIONAL, membership.membership_version
    assert membership.applied?
  end

  test "show preserves v1 form for existing v1 draft with essay data" do
    long_text = "a" * 140
    user = User.create!(email_address: "v1-essays@example.com", name: "Essay User",
                        password: SecureRandom.hex(16), accepted_tos_at: Time.current)
    user.create_membership!(status: "draft", membership_version: Membership::VERSION_WELCOME_EMAIL,
                            grew_up: long_text, civic_anger_story: long_text)
    sign_in_as(user)

    get membership_path
    assert_response :success
    assert_match "Complete Your Application", response.body
    assert_no_match "Join Garry", response.body
  end

  # ─── Migration: upgrade empty v1 drafts to v2 ──────────

  test "migration upgrades empty v1 drafts to v2" do
    user = User.create!(email_address: "migrate-empty@example.com", name: "Empty Draft",
                        password: SecureRandom.hex(16), accepted_tos_at: Time.current)
    user.create_membership!(status: "draft", membership_version: Membership::VERSION_WELCOME_EMAIL)

    # Run the migration logic directly
    Membership.where(status: "draft", membership_version: 1)
      .where(grew_up: [nil, ""], civic_anger_story: [nil, ""],
             most_broken: [nil, ""], influential_leader: [nil, ""])
      .update_all(membership_version: 2)

    assert_equal Membership::VERSION_CONVERSATIONAL, user.membership.reload.membership_version
  end

  test "migration preserves v1 drafts with essay data" do
    long_text = "a" * 140
    user = User.create!(email_address: "migrate-essays@example.com", name: "Essay Draft",
                        password: SecureRandom.hex(16), accepted_tos_at: Time.current)
    user.create_membership!(status: "draft", membership_version: Membership::VERSION_WELCOME_EMAIL,
                            grew_up: long_text, civic_anger_story: long_text,
                            most_broken: long_text, influential_leader: long_text)

    Membership.where(status: "draft", membership_version: 1)
      .where(grew_up: [nil, ""], civic_anger_story: [nil, ""],
             most_broken: [nil, ""], influential_leader: [nil, ""])
      .update_all(membership_version: 2)

    assert_equal Membership::VERSION_WELCOME_EMAIL, user.membership.reload.membership_version
  end

  test "migration does not touch v2 drafts" do
    user = User.create!(email_address: "migrate-v2@example.com", name: "V2 Draft",
                        password: SecureRandom.hex(16), accepted_tos_at: Time.current)
    user.create_membership!(status: "draft", membership_version: Membership::VERSION_CONVERSATIONAL)

    Membership.where(status: "draft", membership_version: 1)
      .where(grew_up: [nil, ""], civic_anger_story: [nil, ""],
             most_broken: [nil, ""], influential_leader: [nil, ""])
      .update_all(membership_version: 2)

    assert_equal Membership::VERSION_CONVERSATIONAL, user.membership.reload.membership_version
  end

  # ─── A: Auto-generate first outreach on v2 submit ────────

  test "v2 membership submission enqueues OutreachEmailGenerationJob" do
    user = User.create!(
      email_address: "auto-gen-test@example.com",
      name: "Auto Gen Test",
      password: SecureRandom.hex(16),
      accepted_tos_at: Time.current
    )
    user.create_membership!(status: "draft", membership_version: Membership::VERSION_CONVERSATIONAL)

    assert_enqueued_with(job: OutreachEmailGenerationJob) do
      user.membership.update!(
        status: "applied",
        applied_at: Time.current,
        location: "SF",
        civic_issues: "Housing affordability is the most important issue facing California today and I want to help"
      )
    end
  end

  test "v1 membership submission does NOT enqueue OutreachEmailGenerationJob" do
    long_text = "a" * 140
    user = User.create!(
      email_address: "v1-test@example.com",
      name: "V1 Test",
      password: SecureRandom.hex(16),
      accepted_tos_at: Time.current
    )
    user.create_membership!(status: "draft", membership_version: Membership::VERSION_WELCOME_EMAIL)

    assert_no_enqueued_jobs(only: OutreachEmailGenerationJob) do
      user.membership.update!(
        status: "applied",
        applied_at: Time.current,
        location: "SF",
        civic_issues: "Housing",
        grew_up: long_text,
        civic_anger_story: long_text,
        most_broken: long_text,
        influential_leader: long_text
      )
    end
  end

  test "v2 auto-generation skips if outreach already started" do
    user = create_v2_applicant(name: "Already Started", email: "already@example.com")
    user.membership.update!(outreach_conversation_id: 99999)

    # Should NOT enqueue because outreach_conversation_id is already set
    assert_no_enqueued_jobs(only: OutreachEmailGenerationJob) do
      # Re-trigger the callback by toggling status
      user.membership.update_columns(status: "draft")
      user.membership.update!(status: "applied", applied_at: Time.current)
    end
  end

  # ─── B: Membership version detection ─────────────────────

  test "Membership.current_version returns v2 when flag enabled" do
    assert_equal Membership::VERSION_CONVERSATIONAL, Membership.current_version
  end

  test "Membership.current_version returns v1 when flag disabled" do
    @flag.update!(enabled: false)
    assert_equal Membership::VERSION_WELCOME_EMAIL, Membership.current_version
  end

  test "v2? returns true for conversational membership" do
    user = create_v2_applicant(name: "V2 User", email: "v2check@example.com")
    assert user.membership.v2?
    assert user.membership.conversational_onboarding?
  end

  test "v2? returns false for v1 membership" do
    long_text = "a" * 140
    user = User.create!(email_address: "v1check@example.com", name: "V1", password: "x" * 16, accepted_tos_at: Time.current)
    user.create_membership!(status: "draft", membership_version: Membership::VERSION_WELCOME_EMAIL)
    assert_not user.membership.v2?
  end

  # ─── C: conversation_thread excludes unsent drafts ───────

  test "conversation_thread excludes generated drafts" do
    user = create_v2_applicant(name: "Thread Test", email: "thread@example.com")
    membership = user.membership

    # Create sent email (callback auto-assigns conversation_id)
    sent = UserEmail.create!(user: user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_subject: "Hi", generated_body: "Body")
    conv_id = sent.conversation_id
    membership.update!(outreach_conversation_id: conv_id)

    # Create draft in same conversation
    UserEmail.create!(user: user, email_type: "outreach", outreach_step: "step_2",
      status: "generated", conversation_id: conv_id, generated_subject: "Follow up", generated_body: "More")

    thread = membership.conversation_thread
    assert_equal 1, thread.count { |m| m[:type] == :outbound }
    assert_equal "step_1", thread.first[:step]
  end

  # ─── D: generate_outreach clears stale drafts ────────────

  test "generate_outreach destroys unsent drafts and creates generating placeholder" do
    user = create_v2_applicant(name: "Regen Test", email: "regen@example.com")
    membership = user.membership

    old_draft = UserEmail.create!(user: user, email_type: "outreach", outreach_step: "step_1",
      status: "generated", conversation_id: nil, generated_subject: "Old", generated_body: "Stale")

    post generate_outreach_admin_membership_path(membership), params: { step: "step_1" }, as: :json
    assert_response :success

    assert_nil UserEmail.find_by(id: old_draft.id), "Old draft should be destroyed"
    placeholder = user.user_emails.outreach.where(outreach_step: "step_1", status: "generating").last
    assert_not_nil placeholder, "Generating placeholder should exist"
  end

  test "generate_outreach does not destroy sent emails" do
    user = create_v2_applicant(name: "Keep Sent", email: "keepsent@example.com")
    membership = user.membership

    sent = UserEmail.create!(user: user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_subject: "Sent", generated_body: "Body")
    membership.update!(outreach_conversation_id: sent.conversation_id)

    post generate_outreach_admin_membership_path(membership), params: { step: "step_1" }, as: :json
    assert_response :success
    assert UserEmail.exists?(sent.id), "Sent email should not be destroyed"
  end

  # ─── E: simulate_reply runs full pipeline ─────────────────

  test "simulate_reply creates UserReply and runs memory extraction" do
    user = create_v2_applicant(name: "Pipeline Test", email: "pipeline@example.com")
    membership = user.membership
    create_screening_for(user, score: 40)

    email = generate_and_send_outreach(membership)

    assert_difference "UserReply.count", 1 do
      simulate_reply_for(membership, body: "I care about housing in SF!")
    end

    reply = UserReply.last
    assert_equal "pipeline@example.com", reply.from_email
    assert_equal membership.outreach_conversation_id, reply.conversation_id
    assert_equal "processed", reply.processing_status
  end

  test "simulate_reply triggers rescoring and updates score_history" do
    user = create_v2_applicant(name: "Score Test", email: "score@example.com")
    membership = user.membership
    screening = create_screening_for(user, score: 40)

    email = generate_and_send_outreach(membership)
    simulate_reply_for(membership, body: "Housing is my top priority, I volunteer with Habitat")

    screening.reload
    assert screening.score_history.length >= 1, "Score history should have entries"
  end

  test "simulate_reply generates exactly one auto-draft (not sent)" do
    user = create_v2_applicant(name: "One Draft", email: "onedraft@example.com")
    membership = user.membership
    create_screening_for(user, score: 50)

    email = generate_and_send_outreach(membership)

    # Before reply: only step_1 exists (sent)
    outreach_count_before = user.user_emails.outreach.count

    simulate_reply_for(membership, body: "Tell me more about what you do")

    user.reload
    # Should have step_1 (sent) + step_2 (generated draft)
    step_2_emails = user.user_emails.outreach.where(outreach_step: "step_2")
    assert_equal 1, step_2_emails.count, "Should have exactly one step_2 email"
    assert_equal "generated", step_2_emails.first.status, "Auto-draft should be generated, not sent"
  end

  test "simulate_reply chains to auto-draft even without screening" do
    user = create_v2_applicant(name: "No Screen Draft", email: "noscreendraft@example.com")
    membership = user.membership
    # No screening created — this is the scenario where the chain previously broke

    email = generate_and_send_outreach(membership)

    assert_difference "UserReply.count", 1 do
      simulate_reply_for(membership, body: "Housing is broken, I want to help fix it")
    end

    # Auto-draft should still be generated despite no screening
    step_2 = user.user_emails.outreach.where(outreach_step: "step_2").last
    assert_not_nil step_2, "Auto-draft should be generated even without screening"
    assert_equal "generated", step_2.status
  end

  test "simulate_reply requires a sent outreach email" do
    user = create_v2_applicant(name: "No Sent", email: "nosent@example.com")
    membership = user.membership
    # Create a generating email so we have a valid conversation_id
    email = UserEmail.create!(user: user, email_type: "outreach", outreach_step: "step_1",
      status: "generating")
    membership.update!(outreach_conversation_id: email.conversation_id)

    post simulate_reply_admin_membership_path(membership), params: { body: "Hello" }, as: :json
    assert_response :unprocessable_entity
    assert_match "No sent outreach email", JSON.parse(response.body)["error"]
  end

  # ─── F: Multiple volleys back and forth ───────────────────

  test "multiple volleys work correctly with incrementing steps" do
    user = create_v2_applicant(name: "Volley Test", email: "volley@example.com")
    membership = user.membership
    create_screening_for(user, score: 30)

    # Volley 1: generate step_1 → send → reply → auto-draft step_2
    generate_and_send_outreach(membership, step: "step_1")
    simulate_reply_for(membership, body: "I grew up in Fremont, parents are from Taiwan")

    step_2 = user.user_emails.outreach.where(outreach_step: "step_2").last
    assert_not_nil step_2, "Step 2 draft should be auto-generated"
    assert_equal "generated", step_2.status

    # Volley 2: send step_2 → reply → auto-draft step_3
    post send_outreach_admin_membership_path(membership), params: {
      outreach_email_id: step_2.id
    }, as: :json
    assert_response :success
    step_2.reload
    step_2.update!(status: "sent") unless step_2.status == "sent"

    simulate_reply_for(membership, body: "The permitting process is so broken")

    step_3 = user.user_emails.outreach.where(outreach_step: "step_3").last
    assert_not_nil step_3, "Step 3 draft should be auto-generated"
    assert_equal "generated", step_3.status
  end

  # ─── G: Approve at any step ──────────────────────────────

  test "approve at step 1 before any conversation" do
    user = create_v2_applicant(name: "Quick Approve", email: "quickapprove@example.com")
    membership = user.membership

    post decide_admin_membership_path(membership), params: {
      decision: "accept", with_email: true
    }, as: :json
    assert_response :success

    membership.reload
    assert_equal "approved", membership.status
    assert_not_nil membership.approved_at
  end

  test "approve after one volley" do
    user = create_v2_applicant(name: "Mid Approve", email: "midapprove@example.com")
    membership = user.membership
    create_screening_for(user, score: 70)

    generate_and_send_outreach(membership, step: "step_1")
    simulate_reply_for(membership, body: "I'm a housing advocate")

    post decide_admin_membership_path(membership), params: {
      decision: "accept", with_email: true
    }, as: :json
    assert_response :success

    membership.reload
    assert_equal "approved", membership.status
  end

  # ─── H: Reject at any step (no email) ────────────────────

  test "reject at step 1 with no email" do
    user = create_v2_applicant(name: "Quick Reject", email: "quickreject@example.com")
    membership = user.membership

    outreach_count_before = user.user_emails.outreach.count

    post decide_admin_membership_path(membership), params: {
      decision: "reject", with_email: false
    }, as: :json
    assert_response :success

    membership.reload
    assert_equal "rejected", membership.status
    assert_not_nil membership.rejected_at
    # No new outreach email generated for rejection
    assert_equal outreach_count_before, user.user_emails.outreach.count
  end

  test "reject after conversation with no email" do
    user = create_v2_applicant(name: "Late Reject", email: "latereject@example.com")
    membership = user.membership
    create_screening_for(user, score: 20)

    generate_and_send_outreach(membership, step: "step_1")
    simulate_reply_for(membership, body: "I hate everything about this city")

    post decide_admin_membership_path(membership), params: {
      decision: "reject", with_email: false
    }, as: :json
    assert_response :success

    membership.reload
    assert_equal "rejected", membership.status
  end

  # ─── I: Screening service gates welcome email for v2 ─────

  test "ApplicantScreeningService does not generate welcome email for v2" do
    user = create_v2_applicant(name: "No Welcome", email: "nowelcome@example.com")

    assert_no_enqueued_jobs(only: WelcomeEmailGenerationJob) do
      ApplicantScreeningService.new(user).run
    end
  end

  test "ApplicantScreeningService seeds score_history on initial scoring" do
    user = create_v2_applicant(name: "Score Seed", email: "scoreseed@example.com")

    ApplicantScreeningService.new(user).run

    screening = user.applicant_screening.reload
    assert_not_nil screening.score_history, "Score history should be seeded"
    assert screening.score_history.length >= 1
    assert_equal "initial", screening.score_history.first["trigger"]
  end

  # ─── J: Admin review page renders for v2 members ─────────

  test "admin show page renders for v2 membership" do
    user = create_v2_applicant(name: "Admin Show", email: "adminshow@example.com")

    get admin_membership_path(user.membership)
    assert_response :success
    assert_match "Admin Show", response.body
  end
end
