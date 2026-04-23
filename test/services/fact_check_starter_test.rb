require "test_helper"

class FactCheckStarterTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    @post = Post.create!(
      title: "Starter Test",
      status: "draft",
      visibility: "public",
      author: @admin,
      newsroom: @newsroom,
      display_date: Time.current,
      generation_status: "generated",
      structured_content: { "body" => "A claim worth checking." }
    )
    @conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
  end

  test "transitions post to fact_checking and enqueues FactCheckJob" do
    assert_enqueued_with(job: FactCheckJob) do
      FactCheckStarter.new(@post, conversation: @conversation).start
    end
    assert_equal "fact_checking", @post.reload.generation_status
    assert_equal "fact_checking", @post.async_job_type
    assert_not_nil @post.async_job_started_at
  end

  test "creates assistant chat message with running tool call" do
    starter = FactCheckStarter.new(@post, conversation: @conversation).start
    msg = starter.chat_message
    assert_equal "assistant", msg.role
    tool_call = msg.metadata["tool_calls"].first
    assert_equal "run_fact_check", tool_call["name"]
    assert_equal "running", tool_call["status"]
  end

  test "raises NoBodyError when post body is blank" do
    @post.update!(structured_content: { "body" => "" })
    assert_raises(FactCheckStarter::NoBodyError) do
      FactCheckStarter.new(@post, conversation: @conversation).start
    end
    assert_no_enqueued_jobs only: FactCheckJob
  end

  test "raises ContentLockedError when post is locked" do
    @post.update!(generation_status: "generating")
    assert_raises(FactCheckStarter::ContentLockedError) do
      FactCheckStarter.new(@post, conversation: @conversation).start
    end
    assert_no_enqueued_jobs only: FactCheckJob
  end

  test "rolls back post status and destroys chat message if enqueue fails" do
    FactCheckJob.expects(:perform_later).raises("boom")

    assert_raises(RuntimeError) do
      FactCheckStarter.new(@post, conversation: @conversation).start
    end

    @post.reload
    assert_equal "generated", @post.generation_status
    assert_nil @post.async_job_type
    assert_nil @post.async_job_started_at
    assert_equal 0, @conversation.chat_messages.where(role: "assistant").count
  end
end
