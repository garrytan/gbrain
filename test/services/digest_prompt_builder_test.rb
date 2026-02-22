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

  test "builds system prompt with key sections" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    result = builder.build

    system = result[:system]
    assert_includes system, "Garry Tan writing a weekly personal email"
    assert_includes system, "## Structure"
    assert_includes system, "## Example emails"
    assert_includes system, "## Voice"
    assert_includes system, "## Accuracy"
    assert_includes system, "## Format"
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

  # --- Election context ---

  test "user message includes election context when present" do
    ctx = @user_context.merge(election_context: "# November 2026 General Election\nDate: November 3, 2026")
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "## Upcoming Election"
    assert_includes msg, "November 2026 General Election"
  end

  test "user message excludes election section when no election context" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    refute_includes msg, "## Upcoming Election"
  end

  test "system prompt includes election guidance" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "ELECTION:"
    assert_includes system, "endorsements or ballot measure positions"
  end

  # --- Section 2: Voice ban list ---

  test "voice section bans AI tells" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "here's the kicker"
    assert_includes system, "here's the thing"
    assert_includes system, "plot twist"
    assert_includes system, "let me break this down"
    assert_includes system, "what does this mean for you?"
    assert_includes system, "the bottom line"
    assert_includes system, "Em dashes"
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

  # --- Section 1: Link requirement ---

  test "top stories require links" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "MUST include a **[Title](url)**"
  end

  # --- Section 6: Tech deprioritization ---

  test "tech deprioritization instruction" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "Do NOT prioritize tech"
  end

  # --- Section 7: Proper names correction ---

  test "proper names correction instruction" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "PROPER NAMES"
    assert_includes system, "CORRECT spelling"
  end

  # --- Section 9: Require at least 1 image ---

  test "requires at least one image" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "MUST include at least one {{media:ID}}"
  end

  # --- Section 10: Formatting polish ---

  test "bold link titles instruction" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "**[Title](url)**"
  end

  test "no colons in headers instruction" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "NOT end with colons"
  end

  # --- Section 11: Casual notes after links ---

  test "allows casual notes after links" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    refute_includes system, "NO descriptions after the links"
    assert_includes system, "short casual note"
  end

  # --- Section 12: No hallucinations ---

  test "no self-corrections instruction" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "NEVER include self-corrections"
  end

  test "verify user claims instruction" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "verify it against the actual user context"
  end

  # --- Section 13: Subscriber pitch ---

  test "includes membership pitch for no_membership users with apply_url" do
    no_membership_context = @user_context.merge(membership_status: "no_membership")
    builder = DigestPromptBuilder.new(
      user_context: no_membership_context,
      posts: @posts,
      apply_url: "https://garryslist.org/membership"
    )
    system = builder.build[:system]

    assert_includes system, "MEMBERSHIP PITCH"
    assert_includes system, "political AI chatbot"
    assert_includes system, "introducing-garry-s-list"
    assert_includes system, "garryslist.org/membership"
    refute_includes system, "FINISH APPLICATION"
  end

  test "includes finish application pitch for draft users with apply_url" do
    draft_context = @user_context.merge(membership_status: "draft")
    builder = DigestPromptBuilder.new(
      user_context: draft_context,
      posts: @posts,
      apply_url: "https://garryslist.org/membership"
    )
    system = builder.build[:system]

    assert_includes system, "FINISH APPLICATION PITCH"
    assert_includes system, "finish your application"
    assert_includes system, "better emails"
    assert_includes system, "garryslist.org/membership"
    refute_includes system, "MEMBERSHIP PITCH"
  end

  test "no membership pitch when apply_url is nil" do
    builder = DigestPromptBuilder.new(
      user_context: @user_context,
      posts: @posts,
      apply_url: nil
    )
    system = builder.build[:system]

    refute_includes system, "MEMBERSHIP PITCH"
    refute_includes system, "FINISH APPLICATION"
  end

  test "subscriber opener in structure for no-membership users" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "Subscriber with no membership"
    assert_includes system, "Introducing Garry's List"
  end

  test "draft opener in structure mentions started application" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "Draft without TOS"
    assert_includes system, "started their"
  end
end
