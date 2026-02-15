require "test_helper"

class DigestPersonalRotationTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @post_catalog = [
      { id: 1, title: "Housing Bill", tldr: "New bill", url: "https://garryslist.org/posts/1",
        channels: ["Housing"], view_count_7d: 100, published_at: "Feb 10", featured_media_id: nil }
    ]
  end

  # ─── Context builder: personalization history ──────────────

  test "build_personalization_history returns recent sent emails with personal_references" do
    # Each email needs its own run (unique constraint on run_id + user_id)
    3.times do |i|
      run = DigestRun.create!(frequency: "weekly", status: "sent", triggered_by: "test")
      UserEmail.create!(
        digest_run: run,
        user: @user,
        status: "sent",
        sent_at: (3 - i).weeks.ago,
        personal_references: {
          "essay_references" => ["essay_#{i}"],
          "memory_references" => ["memory_#{i}"],
          "personal_question" => "question_#{i}"
        }
      )
    end

    builder = DigestContextBuilder.new(@user, @post_catalog)
    history = builder.send(:build_personalization_history)

    assert_equal 3, history.size
    # Most recent first
    assert_equal ["essay_2"], history.first[:references]["essay_references"]
    assert_equal ["essay_0"], history.last[:references]["essay_references"]
  end

  test "build_personalization_history skips emails without personal_references" do
    # One with references, one without (each needs own run)
    run1 = DigestRun.create!(frequency: "weekly", status: "sent", triggered_by: "test")
    UserEmail.create!(
      digest_run: run1, user: @user, status: "sent", sent_at: 1.week.ago,
      personal_references: { "essay_references" => ["civic_anger_story"] }
    )
    run2 = DigestRun.create!(frequency: "weekly", status: "sent", triggered_by: "test")
    UserEmail.create!(
      digest_run: run2, user: @user, status: "sent", sent_at: 2.weeks.ago,
      personal_references: {}
    )

    builder = DigestContextBuilder.new(@user, @post_catalog)
    history = builder.send(:build_personalization_history)

    assert_equal 1, history.size
  end

  test "build_personalization_history limits to 3 most recent" do
    5.times do |i|
      run = DigestRun.create!(frequency: "weekly", status: "sent", triggered_by: "test")
      UserEmail.create!(
        digest_run: run, user: @user, status: "sent", sent_at: (5 - i).weeks.ago,
        personal_references: { "essay_references" => ["essay_#{i}"] }
      )
    end

    builder = DigestContextBuilder.new(@user, @post_catalog)
    history = builder.send(:build_personalization_history)

    assert_equal 3, history.size
  end

  # ─── Prompt builder: exclusion list ────────────────────────

  test "prompt includes exclusion list when personalization history present" do
    context = {
      first_name: "Verified",
      full_name: "Verified User",
      email: "verified@example.com",
      membership_status: "active",
      membership_status_context: "Active member since Jan 2026",
      days_since_signup: 30,
      is_first_digest: false,
      last_digest_sent_at: "Feb 07, 2026",
      personalization_history: [
        { date: "Feb 07", references: { "essay_references" => ["civic_anger_story"], "politician_references" => ["Scott Wiener"], "personal_question" => "How's the ADU going?" } },
        { date: "Jan 31", references: { "essay_references" => ["influential_leader"], "memory_references" => ["Works at robotics startup"] } }
      ]
    }

    prompt = DigestPromptBuilder.new(user_context: context, posts: @post_catalog).build
    user_msg = prompt[:user_message]

    assert_includes user_msg, "Personal touches you already used (DO NOT REPEAT)"
    assert_includes user_msg, "essay: civic_anger_story"
    assert_includes user_msg, "politician: Scott Wiener"
    assert_includes user_msg, "question: How's the ADU going?"
    assert_includes user_msg, "essay: influential_leader"
    assert_includes user_msg, "memory: Works at robotics startup"
    assert_includes user_msg, "Pick different personal details this time"
  end

  test "prompt has no exclusion list for first email (no history)" do
    context = {
      first_name: "New",
      full_name: "New User",
      email: "new@example.com",
      membership_status: "active",
      membership_status_context: "Active member since Feb 2026",
      days_since_signup: 1,
      is_first_digest: true,
      last_digest_sent_at: nil
    }

    prompt = DigestPromptBuilder.new(user_context: context, posts: @post_catalog).build
    user_msg = prompt[:user_message]

    refute_includes user_msg, "Personal touches you already used"
    refute_includes user_msg, "DO NOT REPEAT"
  end

  # ─── Tool schema includes personal_references ─────────────

  test "tool schema requires personal_references" do
    tool = DigestPromptBuilder::TOOL_DEFINITION
    required = tool[:input_schema][:required]

    assert_includes required, "personal_references"
    assert tool[:input_schema][:properties][:personal_references].present?
  end

  # ─── Writer service stores personal_references ─────────────

  test "parse_response extracts personal_references from tool output" do
    service = DigestWriterService.new(user_emails(:generated_email))

    response = {
      tool_use: [{
        input: {
          subject: "Test subject",
          body: "Test body",
          personal_references: {
            essay_references: ["civic_anger_story"],
            politician_references: ["Scott Wiener"],
            personal_question: "What do you think?"
          }
        }
      }]
    }

    parsed = service.send(:parse_tool_response, response, fields: [:subject, :body, :personal_references])

    assert_equal "Test subject", parsed["subject"]
    assert_equal "Test body", parsed["body"]
    assert_equal ["civic_anger_story"], parsed["personal_references"][:essay_references]
  end
end
