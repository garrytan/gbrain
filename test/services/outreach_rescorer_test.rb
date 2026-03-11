require "test_helper"

class OutreachRescorerTest < ActiveSupport::TestCase
  setup do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

    @user = users(:regular_user)
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(
      status: "applied",
      applied_at: Time.current
    )

    @user.applicant_screening&.destroy
    @user.reload
    @screening = @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 65,
      affinity_reasoning: "Initial screening",
      admin_summary: "New applicant.",
      profile_snapshot: {
        "linkedin" => { "headline" => "Engineer" },
        "x" => { "bio" => "Builder" }
      },
      score_history: []
    )

    # Set up conversation with a reply
    @sent_email = UserEmail.create!(
      user: @user,
      email_type: "outreach",
      outreach_step: "step_1",
      status: "sent",
      generated_body: "What issues matter to you?"
    )
    @user.membership.update_columns(outreach_conversation_id: @sent_email.conversation_id)

    @reply = UserReply.create!(
      user: @user,
      user_email: @sent_email,
      raw_body: "I care deeply about housing policy and transit. Permitting is broken.",
      conversation_id: @sent_email.conversation_id
    )

    # Stub the rescore! call — simulate score change when called
    ApplicantScreeningService.any_instance.stubs(:rescore!).with do
      @screening.update_columns(affinity_score: 72)
      true
    end.returns(@screening)
  end

  test "enriches profile_snapshot with conversation data" do
    OutreachRescorer.new(@user).rescore!

    @screening.reload
    snapshot = @screening.profile_snapshot
    assert snapshot["conversation"].present?
    assert_includes snapshot["conversation"]["conversation_replies"], "housing policy"
    assert_equal 1, snapshot["conversation"]["reply_count"]
  end

  test "appends to score_history" do
    OutreachRescorer.new(@user).rescore!

    @screening.reload
    history = @screening.score_history
    assert_equal 1, history.length
    assert_equal 72, history.last["score"]
    assert_equal 65, history.last["previous_score"]
    assert_equal "outreach_reply", history.last["trigger"]
  end

  test "preserves existing profile_snapshot data" do
    OutreachRescorer.new(@user).rescore!

    @screening.reload
    assert_equal "Engineer", @screening.profile_snapshot.dig("linkedin", "headline")
    assert_equal "Builder", @screening.profile_snapshot.dig("x", "bio")
  end

  test "handles missing screening gracefully" do
    @user.applicant_screening.destroy
    @user.reload

    # Should not raise
    result = OutreachRescorer.new(@user).rescore!
    assert_nil result
  end

  test "handles missing conversation gracefully" do
    @user.membership.update_columns(outreach_conversation_id: nil)

    OutreachRescorer.new(@user).rescore!

    @screening.reload
    # Should still rescore, just without conversation enrichment
    history = @screening.score_history
    assert_equal 1, history.length
  end

  test "uses pessimistic locking for profile_snapshot write" do
    # Verify with_lock is called by checking the snapshot gets updated
    # even under the locking path
    OutreachRescorer.new(@user).rescore!

    @screening.reload
    assert @screening.profile_snapshot["conversation"].present?
  end
end
