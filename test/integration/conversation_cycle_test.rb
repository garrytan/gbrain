require "test_helper"

class ConversationCycleTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @user = users(:regular_user)
    long_text = "a" * 140

    # Set up user with membership
    @user.membership&.destroy
    @user.reload
    @membership = @user.create_membership!(
      status: "applied",
      location: "San Francisco, CA",
      why_join: "I care about housing policy and want to make San Francisco better for everyone who lives here",
      civic_issues: "Housing, transit",
      most_broken: long_text,
      influential_leader: long_text,
      grew_up: long_text,
      civic_anger_story: long_text,
      applied_at: Time.current
    )
    @user.applicant_screening&.destroy
    @user.reload
    @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 62,
      affinity_reasoning: "Strong YIMBY alignment",
      admin_summary: "YIMBY parent, pro-housing"
    )
  end

  test "full conversation cycle: welcome → reply → response with threading" do
    # Step 1: Generate welcome email
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_welcome_email",
        input: {
          subject: "Welcome to Garry's List!",
          body: "Hey there,\n\nYour take on housing resonated with me.\n\n-Garry"
        }
      }],
      usage: { input_tokens: 2000, output_tokens: 300 }
    })

    generator = WelcomeEmailGenerator.new(@user)
    welcome_email = generator.generate!

    assert_equal "welcome", welcome_email.email_type
    assert_equal "generated", welcome_email.status
    assert_not_nil welcome_email.conversation_id
    assert_equal welcome_email.id, welcome_email.conversation_id, "Welcome email should be the conversation root"

    # Step 2: Simulate sending (sets sent_message_id)
    welcome_email.update!(
      status: "sent",
      sent_at: Time.current,
      sent_message_id: "<msg-123@resend.dev>"
    )

    # Step 3: User replies to the welcome email
    reply = UserReply.create!(
      user_email: welcome_email,
      user: @user,
      raw_body: "Thanks Garry! Really excited to be part of this.",
      extracted_body: "Thanks Garry! Really excited to be part of this.",
      from_email: @user.email_address,
      subject: "Re: Welcome to Garry's List!",
      message_id: "<reply-456@gmail.com>",
      in_reply_to: "<msg-123@resend.dev>",
      processing_status: "processed",
      inbox_status: "pending"
    )

    # Reply should inherit conversation_id from welcome email
    assert_equal welcome_email.conversation_id, reply.conversation_id

    # Step 4: Generate response to the reply
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_reply",
        input: {
          body: "Great to have you! Housing is one of the biggest issues right now.\n\n-Garry",
          reasoning: "Brief warm response to thanks + housing engagement"
        }
      }],
      usage: { input_tokens: 1500, output_tokens: 100 }
    })

    service = ResponseGenerationService.new(reply)
    response_email = service.generate!

    assert_not_nil response_email
    assert_equal "response", response_email.email_type
    assert_equal "generated", response_email.status
    assert_equal reply.id, response_email.in_response_to_reply_id
    assert_equal welcome_email.conversation_id, response_email.conversation_id, "Response should be in the same conversation"
    assert_equal "needs_review", reply.reload.inbox_status

    # Step 5: Verify conversation thread
    thread = welcome_email.conversation_thread
    assert_equal 3, thread.size, "Thread should have welcome + reply + response"
    assert_equal welcome_email, thread.first
    assert_equal reply, thread.second
    assert_equal response_email, thread.third

    # Step 6: Admin approves and sends response (send_single = approve + immediate send)
    sign_in_as(@admin)
    post send_single_admin_inbox_response_path(response_email), as: :json
    assert_response :success

    response_email.reload
    assert_equal "approved", response_email.status
    assert_equal "responded", reply.reload.inbox_status
  end

  test "reply_to_address uses email- prefix for welcome emails" do
    welcome = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Welcome!",
      generated_body: "Hi"
    )

    # reply_to_address now uses random 10-char alphanumeric token
    assert_match(/^email-[a-z0-9]{10}@reply\.garryslist\.org$/, welcome.reply_to_address)
  end
end
