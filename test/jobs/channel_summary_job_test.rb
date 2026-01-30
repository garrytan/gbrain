# frozen_string_literal: true

require "test_helper"

class ChannelSummaryJobTest < ActiveJob::TestCase
  setup do
    @channel = channels(:housing)
  end

  test "generates summary for channel with posts" do
    # Create some test posts
    author = users(:admin_user)
    post1 = Post.create!(
      title: "Mayor Breed Proposes New Budget",
      subtitle: "The $14 billion budget includes major investments in public safety",
      author: author,
      status: "published",
      published_at: 1.day.ago,
      structured_content: { "body" => "Mayor London Breed unveiled her proposed budget today, focusing on public safety and housing." }
    )
    post1.channels << @channel

    post2 = Post.create!(
      title: "Supervisors Vote on Housing Reform",
      subtitle: "A key vote on streamlining housing approvals",
      author: author,
      status: "published",
      published_at: 2.days.ago,
      structured_content: { "body" => "The Board of Supervisors will vote Tuesday on a measure to speed up housing construction." }
    )
    post2.channels << @channel

    # Stub the Anthropic API
    mock_response = {
      content: "San Francisco politicians are tackling budget and housing issues. Mayor Breed's $14 billion budget prioritizes public safety, while supervisors prepare to vote on housing reform measures."
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    # Run the job
    ChannelSummaryJob.perform_now(@channel.id)

    @channel.reload
    assert @channel.summary.present?, "Summary should be generated"
  end

  test "skips channel with no posts" do
    empty_channel = Channel.create!(
      name: "empty_test",
      display_name: "Empty Test",
      channel_type: "issue"
    )

    ChannelSummaryJob.perform_now(empty_channel.id)

    empty_channel.reload
    assert_nil empty_channel.summary
  end

  test "includes full post content in prompt" do
    author = users(:admin_user)
    post = Post.create!(
      title: "Test Post Title",
      subtitle: "Test subtitle here",
      author: author,
      status: "published",
      published_at: Time.current,
      structured_content: { "body" => "This is the full body content of the post that should be included." }
    )
    post.channels << @channel

    captured_messages = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |args|
      captured_messages = args[:messages]
      true
    end.returns({ content: "Test summary" })

    ChannelSummaryJob.perform_now(@channel.id)

    assert captured_messages.present?
    prompt = captured_messages.first[:content]
    assert_match(/Test Post Title/, prompt)
    assert_match(/Test subtitle here/, prompt)
    assert_match(/full body content/, prompt)
  end
end

# Eval test for channel summary quality - run with PROMPT_EVAL=1
class ChannelSummaryEvalTest < ActiveJob::TestCase
  # Only run these tests when PROMPT_EVAL is set
  def setup
    skip "Set PROMPT_EVAL=1 to run eval tests" unless ENV["PROMPT_EVAL"]
    @channel = channels(:housing)
  end

  test "eval: summary mentions recent developments from posts" do
    author = users(:admin_user)

    # Create posts with specific recent events
    Post.create!(
      title: "Governor Newsom Signs Historic Climate Bill",
      subtitle: "California becomes first state to mandate zero-emission trucks by 2035",
      author: author,
      status: "published",
      published_at: 1.day.ago,
      structured_content: { "body" => "Governor Gavin Newsom signed SB 1234 today, requiring all new trucks sold in California to be zero-emission by 2035. This landmark legislation makes California the first state with such a mandate." }
    ).tap { |p| p.channels << @channel }

    Post.create!(
      title: "SF Supervisors Override Mayor Veto",
      subtitle: "Board votes 8-3 to pass rent control expansion",
      author: author,
      status: "published",
      published_at: 3.days.ago,
      structured_content: { "body" => "The San Francisco Board of Supervisors voted to override Mayor Breed's veto of the rent control expansion bill, extending protections to buildings constructed before 2000." }
    ).tap { |p| p.channels << @channel }

    # Run the actual job (no mocking)
    ChannelSummaryJob.perform_now(@channel.id)

    @channel.reload
    summary = @channel.summary

    puts "\n" + "=" * 60
    puts "CHANNEL SUMMARY EVAL"
    puts "=" * 60
    puts "Channel: #{@channel.display_name}"
    puts "-" * 60
    puts "Generated summary:"
    puts summary
    puts "=" * 60

    # Verify the summary mentions specific recent events
    assert summary.present?, "Summary should be generated"

    # Should mention something specific from the posts, not just generic description
    mentions_specific_event = summary.match?(/climate|truck|emission|zero.emission|newsom|rent.control|veto|supervisors/i)
    assert mentions_specific_event, "Summary should mention specific recent developments, not just generic topic description. Got: #{summary}"
  end
end
