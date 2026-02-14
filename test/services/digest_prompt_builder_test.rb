require "test_helper"

class DigestPromptBuilderTest < ActiveSupport::TestCase
  setup do
    @user_context = {
      first_name: "Mike",
      full_name: "Mike Chen",
      email: "mike@example.com",
      membership_status: "active",
      membership_status_context: "Active member since Jan 2026",
      days_since_signup: 45,
      is_first_digest: false,
      last_digest_sent_at: "Feb 06, 2026",
      political_origin_story: "Got into politics after ADU fight",
      issue_positions: [{ "issue" => "housing", "stance" => "support", "reasoning" => "YIMBY" }],
      admired_politicians: [{ "name" => "Scott Wiener", "reasons" => "housing bills" }],
      memories: ["[confident] Works as a tech founder in SoMa"],
      essays: { why_join: "I care about housing in SF" },
      supported_channels: [{ name: "Housing & YIMBY", confidence: 80 }],
      recent_reads: [{ title: "BART Expansion", days_ago: 3 }]
    }

    @posts = [
      {
        id: 1, title: "Housing Bill", tldr: "New bill", url: "https://garryslist.org/posts/1",
        channels: ["Housing"], view_count_7d: 500, published_at: "Feb 10",
        featured_media_id: 101, user_has_read: false, user_channel_match: ["Housing"]
      }
    ]
  end

  test "builds system prompt with voice guide" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    result = builder.build

    system = result[:system]
    assert_includes system, "Garry Tan writing a weekly personal email"
    assert_includes system, "Garry's Voice"
    assert_includes system, "Don't Sound Like AI"
    assert_includes system, "VOCABULARY"
  end

  test "system prompt includes structure guidelines" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    result = builder.build

    system = result[:system]
    assert_includes system, "Hi {first_name}"
    assert_includes system, "TOP 3 STORIES"
    assert_includes system, "THE QUESTION"
    assert_includes system, "-Garry"
    assert_includes system, "garryslist.org/account"
  end

  test "system prompt includes special instructions when provided" do
    builder = DigestPromptBuilder.new(
      user_context: @user_context,
      posts: @posts,
      special_instructions: "Focus on housing this week"
    )
    result = builder.build

    assert_includes result[:system], "Focus on housing this week"
    assert_includes result[:system], "Special Instructions"
  end

  test "user message includes user context" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    result = builder.build

    msg = result[:user_message]
    assert_includes msg, "Mike (Mike Chen)"
    assert_includes msg, "Active member since Jan 2026"
    assert_includes msg, "Days since signup: 45"
    assert_includes msg, "First digest: no"
    assert_includes msg, "Last digest: Feb 06, 2026"
  end

  test "user message includes issue positions" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "housing: support"
    assert_includes msg, "YIMBY"
  end

  test "user message includes politicians" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "Scott Wiener"
    assert_includes msg, "housing bills"
  end

  test "user message includes essays" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "I care about housing in SF"
  end

  test "user message includes memories" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "tech founder in SoMa"
  end

  test "user message includes post catalog" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "POST #1: Housing Bill"
    assert_includes msg, "TLDR: New bill"
    assert_includes msg, "Image: {{media:101}}"
    assert_includes msg, "User has read: no"
    assert_includes msg, "Matches user channels: Housing"
  end

  test "user message includes reading behavior" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "BART Expansion"
    assert_includes msg, "3 days ago"
  end

  test "user message includes channel preferences" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "Supports: Housing & YIMBY"
  end

  test "tool definition is included" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    result = builder.build

    assert_equal "write_digest_email", result[:tool][:name]
    assert_includes result[:tool][:input_schema][:properties].keys, :subject
    assert_includes result[:tool][:input_schema][:properties].keys, :body
  end

  test "handles minimal user context" do
    minimal = {
      first_name: "Jane",
      full_name: "Jane Doe",
      email: "jane@example.com",
      membership_status: "applied",
      membership_status_context: "Application pending",
      days_since_signup: 1,
      is_first_digest: true
    }

    builder = DigestPromptBuilder.new(user_context: minimal, posts: [])
    result = builder.build

    assert_includes result[:user_message], "Jane (Jane Doe)"
    assert_includes result[:user_message], "First digest: yes"
  end

  test "custom preferences URL" do
    builder = DigestPromptBuilder.new(
      user_context: @user_context,
      posts: @posts,
      preferences_url: "https://custom.example.com/prefs"
    )
    result = builder.build

    assert_includes result[:system], "https://custom.example.com/prefs"
  end
end
