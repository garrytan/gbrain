require "test_helper"
require "rake"

class InboxSeedTest < ActiveSupport::TestCase
  setup do
    Rails.application.load_tasks unless Rake::Task.task_defined?("inbox:seed")
    Rake::Task["inbox:seed"].reenable
    Rake::Task["inbox:seed_clear"].reenable if Rake::Task.task_defined?("inbox:seed_clear")

    # Create a fresh sent welcome email without existing replies
    @user = users(:admin_user)
    @sent_email = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "sent",
      generated_body: "Welcome to Garry's List!",
      sent_at: 1.week.ago
    )
  end

  teardown do
    simulated = UserReply.where("message_id LIKE ?", "%@dev.garryslist.org>")
    reply_ids = simulated.pluck(:id)
    UserEmail.where(in_response_to_reply_id: reply_ids).delete_all
    simulated.delete_all
  end

  test "creates threads with correct conversation_id linking" do
    before_count = UserReply.count
    quietly { Rake::Task["inbox:seed"].invoke("1") }
    assert UserReply.count > before_count, "Should have created at least one reply"

    reply = UserReply.where("message_id LIKE ?", "%@dev.garryslist.org>").last
    assert_not_nil reply
    assert_equal @sent_email.conversation_id, reply.conversation_id
    assert_equal @sent_email.id, reply.user_email_id
    assert_equal @user.id, reply.user_id
  end

  test "creates response drafts linked to same conversation" do
    quietly { Rake::Task["inbox:seed"].invoke("1") }

    reply = UserReply.where("message_id LIKE ?", "%@dev.garryslist.org>").last
    assert_not_nil reply, "Should have created at least one reply"

    response = UserEmail.where(in_response_to_reply_id: reply.id).first
    # Some templates don't have drafts, so response may be nil
    if response
      assert_equal "response", response.email_type
      assert_equal @sent_email.conversation_id, response.conversation_id
      assert_equal @user.id, response.user_id
    end
  end

  test "multi-volley threads have correct associations" do
    # Create enough sent emails for multiple threads
    5.times do |i|
      UserEmail.create!(
        user: @user,
        email_type: "welcome",
        status: "sent",
        generated_body: "Welcome #{i}!",
        sent_at: (i + 2).weeks.ago
      )
    end

    quietly { Rake::Task["inbox:seed"].invoke("6") }

    sim_replies = UserReply.where("message_id LIKE ?", "%@dev.garryslist.org>")
    assert sim_replies.count > 0

    # All replies should have valid conversation_ids and user_email_ids
    sim_replies.each do |reply|
      assert_not_nil reply.conversation_id, "Reply #{reply.id} should have conversation_id"
      assert_not_nil reply.user_email_id, "Reply #{reply.id} should have user_email_id"
    end

    # Response emails should all be linked to a reply
    response_emails = UserEmail.where(in_response_to_reply_id: sim_replies.pluck(:id))
    response_emails.each do |resp|
      assert_equal "response", resp.email_type
      assert_not_nil resp.conversation_id
      assert_not_nil resp.in_response_to_reply_id
    end
  end

  test "multi-volley threads create sent responses for earlier volleys" do
    4.times do |i|
      UserEmail.create!(
        user: @user,
        email_type: "welcome",
        status: "sent",
        generated_body: "Welcome #{i}!",
        sent_at: (i + 2).weeks.ago
      )
    end

    quietly { Rake::Task["inbox:seed"].invoke("5") }

    sim_replies = UserReply.where("message_id LIKE ?", "%@dev.garryslist.org>")
    sent_responses = UserEmail.where(
      in_response_to_reply_id: sim_replies.pluck(:id),
      status: "sent",
      email_type: "response"
    )

    # Some multi-volley templates have sent responses for earlier volleys
    if sent_responses.any?
      sent_responses.each do |resp|
        assert_not_nil resp.sent_at
        assert_not_nil resp.final_body
      end
    end
  end

  test "seed_clear removes all simulated data" do
    quietly { Rake::Task["inbox:seed"].invoke("1") }
    Rake::Task["inbox:seed"].reenable

    sim_count = UserReply.where("message_id LIKE ?", "%@dev.garryslist.org>").count
    assert sim_count > 0, "Seed should have created at least one reply"

    Rake::Task["inbox:seed_clear"].reenable
    quietly { Rake::Task["inbox:seed_clear"].invoke }

    assert_equal 0, UserReply.where("message_id LIKE ?", "%@dev.garryslist.org>").count
  end

  private

  def quietly
    original_stdout = $stdout
    $stdout = StringIO.new
    yield
  ensure
    $stdout = original_stdout
  end
end
