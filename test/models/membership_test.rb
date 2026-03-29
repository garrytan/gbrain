require "test_helper"

class MembershipTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
  end

  # ─── Essay validations ──────────────────────────────────────

  test "draft membership does not require essay fields" do
    membership = Membership.new(
      user: @user,
      status: "draft",
      membership_type: "standard"
    )
    assert membership.valid?, membership.errors.full_messages.join(", ")
  end

  test "applied membership requires essay fields" do
    membership = Membership.new(
      user: @user,
      status: "applied",
      membership_type: "standard",
      location: "San Francisco, CA",
      civic_issues: "Housing",
      civic_engagement: "Voted"
    )
    assert_not membership.valid?
    assert membership.errors[:grew_up].any?
    assert membership.errors[:civic_anger_story].any?
    assert membership.errors[:most_broken].any?
    assert membership.errors[:influential_leader].any?
  end

  test "essay fields require 80 character minimum" do
    membership = Membership.new(
      user: @user,
      status: "applied",
      membership_type: "standard",
      location: "San Francisco, CA",
      civic_issues: "Housing",
      civic_engagement: "Voted",
      grew_up: "Short",
      civic_anger_story: "Short",
      most_broken: "Short",
      influential_leader: "Short"
    )
    assert_not membership.valid?
    assert membership.errors[:grew_up].any? { |e| e.include?("80") }
    assert membership.errors[:civic_anger_story].any? { |e| e.include?("80") }
    assert membership.errors[:most_broken].any? { |e| e.include?("80") }
    assert membership.errors[:influential_leader].any? { |e| e.include?("80") }
  end

  test "valid applied membership with all essays" do
    long_text = "a" * 140
    membership = Membership.new(
      user: @user,
      status: "applied",
      membership_type: "standard",
      location: "San Francisco, CA",
      civic_issues: "Housing",
      civic_engagement: "Voted",
      grew_up: long_text,
      civic_anger_story: long_text,
      most_broken: long_text,
      influential_leader: long_text
    )
    assert membership.valid?, membership.errors.full_messages.join(", ")
  end

  # ─── State transition methods ──────────────────────────────

  test "approve! sets status to approved and approved_at" do
    long_text = "a" * 140
    membership = @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )

    membership.approve!

    assert_equal "approved", membership.status
    assert_not_nil membership.approved_at
  end

  test "approve! stores approved_by when admin provided" do
    long_text = "a" * 140
    admin = users(:admin_user)
    membership = @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )

    membership.approve!(approved_by: admin)

    assert_equal "approved", membership.status
    assert_equal admin, membership.approved_by
  end

  test "approve! works without approved_by (backward compatible)" do
    long_text = "a" * 140
    membership = @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )

    membership.approve!

    assert_equal "approved", membership.status
    assert_nil membership.approved_by
  end

  test "reject! sets status to rejected and rejected_at" do
    long_text = "a" * 140
    membership = @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )

    membership.reject!

    assert_equal "rejected", membership.status
    assert_not_nil membership.rejected_at
  end

  test "activate! sets status active with expires_at" do
    long_text = "a" * 140
    membership = @user.create_membership!(
      status: "approved", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text,
      applied_at: 2.days.ago, approved_at: Time.current
    )

    membership.activate!(source: "stripe")

    assert_equal "active", membership.status
    assert_equal "stripe", membership.activation_source
    assert_not_nil membership.activated_at
    assert_in_delta 1.year.from_now, membership.expires_at, 5.seconds
  end

  test "grant_lifetime! sets lifetime membership" do
    long_text = "a" * 140
    membership = @user.create_membership!(
      status: "approved", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text,
      applied_at: 2.days.ago, approved_at: Time.current
    )

    membership.grant_lifetime!

    assert_equal "active", membership.status
    assert_equal "lifetime", membership.membership_type
    assert_nil membership.expires_at
  end

  test "unapprove! reverts approved back to applied" do
    long_text = "a" * 140
    membership = @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )
    membership.approve!
    assert_equal "approved", membership.status

    membership.unapprove!

    assert_equal "applied", membership.status
    assert_nil membership.approved_at
  end

  test "unapprove! raises on active membership" do
    membership = memberships(:verified_user_membership)
    assert_equal "active", membership.status

    assert_raises(ActiveRecord::RecordInvalid) do
      membership.unapprove!
    end
  end

  test "unreject! reverts rejected back to applied" do
    long_text = "a" * 140
    membership = @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )
    membership.reject!
    assert_equal "rejected", membership.status
    assert_not_nil membership.rejected_at

    membership.unreject!

    assert_equal "applied", membership.status
    assert_nil membership.rejected_at
  end

  test "unreject! raises on active membership" do
    membership = memberships(:verified_user_membership)
    assert_equal "active", membership.status

    assert_raises(ActiveRecord::RecordInvalid) do
      membership.unreject!
    end
  end

  test "edit_application! reverts applied back to draft" do
    long_text = "a" * 140
    membership = @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text,
      applied_at: Time.current, evaluation_data: { "passed" => true }
    )

    membership.edit_application!

    assert_equal "draft", membership.status
    assert_nil membership.applied_at
    assert_equal({}, membership.evaluation_data)
  end

  test "edit_application! raises on active membership" do
    membership = memberships(:verified_user_membership)
    assert_equal "active", membership.status

    assert_raises(ActiveRecord::RecordInvalid) do
      membership.edit_application!
    end
  end

  test "applied to draft transition is allowed" do
    long_text = "a" * 140
    membership = @user.create_membership!(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )

    membership.status = "draft"
    assert membership.valid?, membership.errors.full_messages.join(", ")
  end

  # ─── safe_extracted_profile_data ──────────────────────────

  test "safe_extracted_profile_data dereferences rich format to flat strings" do
    membership = @user.create_membership!(
      status: "draft",
      extracted_profile_data: {
        "occupation" => { "value" => "Engineer", "confidence" => "medium", "extracted_at" => "2025-01-01T00:00:00Z" },
        "location" => { "value" => "Oakland", "confidence" => "high", "extracted_at" => "2025-01-01T00:00:00Z" }
      }
    )
    epd = membership.safe_extracted_profile_data
    assert_equal "Engineer", epd["occupation"]
    assert_equal "Oakland", epd["location"]
  end

  test "safe_extracted_profile_data passes through legacy flat strings" do
    membership = @user.create_membership!(
      status: "draft",
      extracted_profile_data: { "occupation" => "Engineer", "location" => "Oakland" }
    )
    epd = membership.safe_extracted_profile_data
    assert_equal "Engineer", epd["occupation"]
    assert_equal "Oakland", epd["location"]
  end

  test "safe_extracted_profile_data handles nil and empty" do
    membership = @user.create_membership!(status: "draft", extracted_profile_data: nil)
    assert_equal({}, membership.safe_extracted_profile_data)

    membership.update_columns(extracted_profile_data: {})
    membership.reload
    assert_equal({}, membership.safe_extracted_profile_data)
  end

  test "safe_extracted_profile_data handles mixed format" do
    membership = @user.create_membership!(
      status: "draft",
      extracted_profile_data: {
        "occupation" => { "value" => "Engineer", "confidence" => "medium", "extracted_at" => "2025-01-01T00:00:00Z" },
        "location" => "Oakland"
      }
    )
    epd = membership.safe_extracted_profile_data
    assert_equal "Engineer", epd["occupation"]
    assert_equal "Oakland", epd["location"]
  end

  # ─── Status regression validation ─────────────────────────

  test "active membership cannot go back to applied" do
    membership = memberships(:verified_user_membership)

    membership.status = "applied"
    assert_not membership.valid?
    assert membership.errors[:status].any? { |e| e.include?("cannot transition") }
  end

  test "draft to applied is allowed" do
    long_text = "a" * 140
    membership = @user.create_membership!(status: "draft")

    membership.assign_attributes(
      status: "applied", location: "SF", civic_issues: "Housing",
      civic_engagement: "Voted", grew_up: long_text, civic_anger_story: long_text,
      most_broken: long_text, influential_leader: long_text, applied_at: Time.current
    )
    assert membership.valid?, membership.errors.full_messages.join(", ")
  end

  # ─── Membership version ─────────────────────────────────

  test "v2? returns true for conversational membership" do
    membership = @user.create_membership!(status: "draft", membership_version: Membership::VERSION_CONVERSATIONAL)
    assert membership.v2?
    assert membership.conversational_onboarding?
  end

  test "v2? returns false for v1 membership" do
    membership = @user.create_membership!(status: "draft", membership_version: Membership::VERSION_WELCOME_EMAIL)
    assert_not membership.v2?
    assert_not membership.conversational_onboarding?
  end

  test "v2 membership skips essay validation" do
    membership = @user.create_membership!(
      status: "draft",
      membership_version: Membership::VERSION_CONVERSATIONAL
    )
    membership.assign_attributes(
      status: "applied", location: "SF",
      civic_issues: "Housing affordability is the most important issue in the Bay Area and I want to help fix it",
      applied_at: Time.current
    )
    assert membership.valid?, "v2 should skip essay validation: #{membership.errors.full_messages.join(", ")}"
  end

  test "conversation_thread excludes generated drafts" do
    membership = @user.create_membership!(status: "draft", membership_version: Membership::VERSION_CONVERSATIONAL)

    # Create sent email first (its id becomes the conversation_id via callback)
    sent = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_body: "Hi")
    conv_id = sent.conversation_id
    membership.update!(outreach_conversation_id: conv_id)

    # Create a draft in the same conversation
    UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_2",
      status: "generated", conversation_id: conv_id, generated_body: "Draft")

    thread = membership.conversation_thread
    outbound = thread.select { |m| m[:type] == :outbound }
    assert_equal 1, outbound.length, "Only sent emails should appear in thread"
  end

  test "conversation_thread orders by step sequence, not created_at" do
    membership = @user.create_membership!(status: "draft", membership_version: Membership::VERSION_CONVERSATIONAL)

    # step_1 sent yesterday
    step1 = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_body: "Email 1", sent_at: 2.days.ago)
    conv_id = step1.conversation_id
    membership.update!(outreach_conversation_id: conv_id)

    # step_2 draft created BEFORE the reply (simulates pre-generation),
    # but sent AFTER the reply
    step2 = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_2",
      status: "sent", conversation_id: conv_id, generated_body: "Email 2",
      created_at: 1.day.ago - 1.hour, sent_at: 12.hours.ago)

    # Reply arrives between step_1 sent and step_2 sent
    reply = UserReply.create!(user: @user, conversation_id: conv_id,
      raw_body: "Thanks!", created_at: 1.day.ago, from_email: "test@example.com")

    thread = membership.conversation_thread
    assert_equal 3, thread.length
    assert_equal :outbound, thread[0][:type], "First should be step_1"
    assert_equal "step_1", thread[0][:step]
    assert_equal :inbound, thread[1][:type], "Second should be the reply"
    assert_equal :outbound, thread[2][:type], "Third should be step_2"
    assert_equal "step_2", thread[2][:step]
  end

  test "conversation_thread includes replies before first outbound" do
    membership = @user.create_membership!(status: "draft", membership_version: Membership::VERSION_CONVERSATIONAL)

    step1 = UserEmail.create!(user: @user, email_type: "outreach", outreach_step: "step_1",
      status: "sent", generated_body: "Email 1", sent_at: 1.day.ago)
    conv_id = step1.conversation_id
    membership.update!(outreach_conversation_id: conv_id)

    # Cold inbound reply that arrived before step_1 was sent
    UserReply.create!(user: @user, conversation_id: conv_id,
      raw_body: "I applied!", created_at: 2.days.ago, from_email: "test@example.com")

    thread = membership.conversation_thread
    assert_equal 2, thread.length
    assert_equal :inbound, thread[0][:type], "Early reply should come first"
    assert_equal :outbound, thread[1][:type], "Outbound should come after"
  end

  test "auto_generate_first_outreach fires on v2 submit" do
    flag = FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }
    flag.update!(enabled: true)

    membership = @user.create_membership!(status: "draft", membership_version: Membership::VERSION_CONVERSATIONAL)

    # Model tests don't have assert_enqueued_with; check the job queue directly
    assert_difference "ActiveJob::Base.queue_adapter.enqueued_jobs.select { |j| j['job_class'] == 'OutreachEmailGenerationJob' }.size", 1 do
      membership.update!(status: "applied", applied_at: Time.current, location: "SF",
        civic_issues: "Housing affordability is the most important issue in the Bay Area and I want to help")
    end
  ensure
    flag&.update!(enabled: false)
  end

  # ─── block! / restore_from_block! transitions ─────────────

  test "approved to blocked transition works" do
    membership = memberships(:verified_user_membership)
    membership.update_columns(status: "approved", activated_at: nil)
    membership.block!
    assert_equal "blocked", membership.status
    assert_equal "approved", membership.status_before_block
  end

  test "active to blocked transition works" do
    membership = memberships(:verified_user_membership)
    assert_equal "active", membership.status
    membership.block!
    assert_equal "blocked", membership.status
    assert_equal "active", membership.status_before_block
  end

  test "restore_from_block restores pre-block status" do
    membership = memberships(:verified_user_membership)
    membership.block!
    assert_equal "blocked", membership.status

    membership.restore_from_block!
    assert_equal "active", membership.status
    assert_nil membership.status_before_block
  end

  test "re-blocking does not overwrite status_before_block" do
    membership = memberships(:verified_user_membership)
    membership.block!
    assert_equal "active", membership.status_before_block

    # Calling block! again when already blocked should not overwrite
    membership.block!
    assert_equal "active", membership.status_before_block
  end

  test "restore_from_block defaults to applied when status_before_block is nil" do
    membership = memberships(:verified_user_membership)
    membership.update_columns(status: "blocked", status_before_block: nil)
    membership.restore_from_block!
    assert_equal "applied", membership.status
  end
end
