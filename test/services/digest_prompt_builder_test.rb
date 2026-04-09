require "test_helper"

class DigestPromptBuilderTest < ActiveSupport::TestCase
  setup do
    # Most tests here verify the hardcoded fallback content (identity/structure/examples).
    # Disable WritingContexts so tests hit default_context_instructions, not the simplified fixture.
    ENV["DISABLE_WRITING_CONTEXTS"] = "1"

    @user_context = {
      first_name: "Mike",
      full_name: "Mike Chen",
      email: "mike@example.com",
      membership_status: "active",
      membership_status_context: "Active member since Jan 2026",
      days_since_signup: 45,
      is_first_digest: false,
      last_digest_sent_at: "Feb 06, 2026",
      digest_count: 12,
      political_origin_story: "Got into politics after ADU fight",
      issue_positions: [{ "issue" => "housing", "stance" => "support", "reasoning" => "YIMBY" }],
      admired_politicians: [{ "name" => "Scott Wiener", "reasons" => "housing bills" }],
      memories: ["[confident] Works as a tech founder in SoMa"],
      essays: { why_join: "I care about housing in SF" },
      supported_channels: [{ name: "Housing & YIMBY", confidence: 80 }]
    }

    @posts = [
      {
        id: 1, title: "Housing Bill", tldr: "New bill", url: "https://garryslist.org/posts/1",
        channels: ["Housing"], view_count_7d: 500, published_at: "Feb 10",
        featured_media_id: 101, user_has_read: false, user_channel_match: ["Housing"]
      }
    ]
  end

  teardown do
    ENV.delete("DISABLE_WRITING_CONTEXTS")
  end

  test "builds system prompt with key sections" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    result = builder.build

    system = result[:system]
    assert_includes system, "Garry Tan writing a daily personal email"
    assert_includes system, "## Structure"
    assert_includes system, "## Example emails"
    assert_includes system, "## Voice"
    assert_includes system, "## Accuracy"
    assert_includes system, "## Format"
  end

  test "system prompt includes new structure guidelines" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "ARTICLE SELECTION (5 articles max"
    assert_includes system, "Pick UP TO 5 articles total"
    assert_includes system, "QUESTION (optional)"
    assert_includes system, "relevance label"
    assert_includes system, "-Garry"
  end

  test "tool schema does not instruct LLM to generate preferences footer" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    result = builder.build

    tool = result[:tool]
    body_description = tool[:input_schema][:properties][:body][:description]

    # The mailer layout already adds an unsubscribe/account link footer.
    # The LLM should not be instructed to generate a duplicate.
    refute_includes body_description, "preferences_url"
    refute_includes body_description, "change how often"
    refute_includes body_description, "PS here"
  end

  test "system prompt bans chatty openers instead of suggesting them" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    # Old opener menu patterns should be gone
    refute_includes system, "New signup:"
    refute_includes system, "Subscriber with no membership"
    refute_includes system, "Draft without TOS"
    # Ban list should be present
    assert_includes system, "Do NOT use"
    assert_includes system, "glad you're here"  # in the ban list
    assert_includes system, "welcome aboard"    # in the ban list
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
    msg = builder.build[:user_message]

    assert_includes msg, "Mike (Mike Chen)"
    assert_includes msg, "Active member since Jan 2026"
    assert_includes msg, "Days since signup: 45"
    assert_includes msg, "First digest: no"
    assert_includes msg, "Last digest: Feb 06, 2026"
    assert_includes msg, "Digests sent so far: 12"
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
    assert_includes msg, "Already seen by user: no"
    assert_includes msg, "never mention this to the user"
    assert_includes msg, "Matches user channels: Housing"
  end

  test "user message does NOT include reading history" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    refute_includes msg, "What they've been reading"
    refute_includes msg, "BART Expansion"
  end

  test "user message includes channel preferences" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "Interested in: Housing & YIMBY"
    assert_includes msg, "INTERNAL"
  end

  test "tool definition is included" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    result = builder.build

    assert_equal "write_digest_email", result[:tool][:name]
    assert_includes result[:tool][:input_schema][:properties].keys, :subject
    assert_includes result[:tool][:input_schema][:properties].keys, :body
  end

  test "tool definition includes article_selections field" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    result = builder.build

    properties = result[:tool][:input_schema][:properties]
    assert_includes properties.keys, :article_selections
    assert_equal "array", properties[:article_selections][:type]
    assert_includes result[:tool][:input_schema][:required], "article_selections"
  end

  test "user message does not include view counts" do
    posts_with_views = [
      @posts.first.merge(view_count_7d: 500)
    ]
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: posts_with_views)
    msg = builder.build[:user_message]

    refute_includes msg, "Views (7d)"
    refute_includes msg, "500"
  end

  test "system prompt includes matchmaking directive" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "ARTICLE SELECTION (5 articles max"
    assert_includes system, "matchmaking"
    assert_includes system, "Pick UP TO 5 articles total"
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

  # --- Voice ban list ---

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

  # --- Link and image requirements ---

  test "top stories require links" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "**[Title](url)** link"
  end

  test "tech deprioritization instruction" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "Leading with tech/AI stories for non-tech users"
  end

  test "proper names correction instruction" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "PROPER NAMES"
    assert_includes system, "CORRECT spelling"
  end

  test "requires at least one image" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "MUST include at least one {{media:ID}}"
  end

  test "bold link titles instruction" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "**[Title](url)**"
  end

  test "no duplicate topics instruction" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "Each article MUST cover a different topic"
  end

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

  test "bans referencing user reading history" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "NEVER reference what the user has read"
    assert_includes system, "editorial"
    assert_includes system, "never surveillance"
  end

  test "bans needy and prodding tone" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "NEVER needy, prodding"
    assert_includes system, "still waiting on your application"  # in the ban list
  end

  # --- Action group CTA ---

  test "tool definition includes optional action_group_cta field" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    result = builder.build

    properties = result[:tool][:input_schema][:properties]
    assert_includes properties.keys, :action_group_cta
    assert_equal "object", properties[:action_group_cta][:type]
    refute_includes result[:tool][:input_schema][:required], "action_group_cta"
  end

  test "action group CTA section included for member with groups" do
    ctx = @user_context.merge(
      action_groups: [
        { id: 1, name: "Housing Reform", description: "Housing advocacy", member_count: 5, url: "https://garryslist.org/action_groups/1" }
      ],
      joined_action_group_ids: [],
      civic_issues_selected: ["Housing"]
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "Action Group CTA"
    assert_includes system, "Housing Reform"
    assert_includes system, "Do NOT write any action group text in the body"
    refute_includes system, "NOT a member"
  end

  test "action group CTA section shows group list for draft user" do
    ctx = @user_context.merge(
      membership_status: "draft",
      action_groups: [
        { id: 1, name: "Housing Reform", description: "Housing advocacy", member_count: 5, url: "https://garryslist.org/action_groups/1" }
      ],
      joined_action_group_ids: [],
      civic_issues_selected: ["Housing"]
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts, apply_url: "https://garryslist.org/membership")
    system = builder.build[:system]

    assert_includes system, "Housing Reform"
    assert_includes system, "action_group_cta"
  end

  test "action group CTA section marks already-joined groups" do
    ctx = @user_context.merge(
      action_groups: [
        { id: 1, name: "Housing Reform", description: "Housing advocacy", member_count: 5, url: "https://garryslist.org/action_groups/1" }
      ],
      joined_action_group_ids: [1],
      civic_issues_selected: ["Housing"]
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "USER ALREADY JOINED"
  end

  test "action group CTA section is nil when no groups in context" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    section = builder.send(:action_group_cta_section)

    assert_nil section
  end

  # --- Question + CTA mutual exclusivity ---

  test "question suppressed when action groups are active" do
    ctx = @user_context.merge(
      action_groups: [
        { id: 1, name: "Housing Reform", description: "Housing advocacy", member_count: 5, url: "https://garryslist.org/action_groups/1" }
      ],
      joined_action_group_ids: []
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    system = builder.build[:system]

    refute_includes system, "QUESTION (optional)"
    assert_includes system, "Action Group CTA"
  end

  test "question present when no action groups" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "QUESTION (optional)"
  end

  test "question present when action groups feature flag is off" do
    FeatureFlag.find_by(key: "digest_action_group_cta").update!(enabled: false)
    ctx = @user_context.merge(
      action_groups: [
        { id: 1, name: "Housing Reform", description: "Housing advocacy", member_count: 5, url: "https://garryslist.org/action_groups/1" }
      ],
      joined_action_group_ids: []
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "QUESTION (optional)"
  end

  test "question and subscriber pitch both present for draft user without action groups" do
    ctx = @user_context.merge(membership_status: "draft")
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts, apply_url: "https://garryslist.org/membership")
    system = builder.build[:system]

    assert_includes system, "QUESTION (optional)"
    assert_includes system, "FINISH APPLICATION"
  end

  test "question suppressed via WritingContext when action groups active" do
    ENV.delete("DISABLE_WRITING_CONTEXTS")
    ctx = @user_context.merge(
      action_groups: [
        { id: 1, name: "Housing Reform", description: "Housing advocacy", member_count: 5, url: "https://garryslist.org/action_groups/1" }
      ],
      joined_action_group_ids: []
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    system = builder.build[:system]

    refute_includes system, "QUESTION (optional)"
  end

  test "subscriber pitch suppressed when action groups are active and user has civic signals" do
    ctx = @user_context.merge(
      membership_status: "draft",
      action_groups: [
        { id: 1, name: "Housing Reform", description: "Housing advocacy", member_count: 5, url: "https://garryslist.org/action_groups/1" }
      ],
      joined_action_group_ids: [],
      civic_issues_selected: ["Housing"]
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts, apply_url: "https://garryslist.org/membership")
    system = builder.build[:system]

    refute_includes system, "FINISH APPLICATION"
    refute_includes system, "haven't finished your application"
    refute_includes system, "MEMBERSHIP PITCH"
    refute_includes system, "ready to go deeper"
  end

  test "subscriber pitch NOT suppressed when action groups active but user has no civic signals" do
    ctx = @user_context.merge(
      membership_status: "draft",
      action_groups: [
        { id: 1, name: "Housing Reform", description: "Housing advocacy", member_count: 5, url: "https://garryslist.org/action_groups/1" }
      ],
      joined_action_group_ids: []
      # no civic_issues_selected — user won't match any group
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts, apply_url: "https://garryslist.org/membership")
    system = builder.build[:system]

    assert_includes system, "FINISH APPLICATION"
  end

  test "subscriber pitch still works when action groups feature flag is off" do
    FeatureFlag.find_by(key: "digest_action_group_cta").update!(enabled: false)
    ctx = @user_context.merge(membership_status: "draft")
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts, apply_url: "https://garryslist.org/membership")
    system = builder.build[:system]

    assert_includes system, "FINISH APPLICATION"
  end

  test "user message includes civic_issues_selected when present" do
    ctx = @user_context.merge(civic_issues_selected: ["Housing", "Education"])
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "Civic issues selected"
    assert_includes msg, "Housing, Education"
  end

  test "question template var in digest_context_vars" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    vars = builder.send(:digest_context_vars)

    assert vars.key?(:question)
    assert_includes vars[:question], "QUESTION (optional)"
  end

  test "question template var empty when action groups active" do
    ctx = @user_context.merge(
      action_groups: [
        { id: 1, name: "Housing Reform", description: "Test", member_count: 0, url: "https://garryslist.org/action_groups/1" }
      ],
      joined_action_group_ids: []
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    vars = builder.send(:digest_context_vars)

    assert_equal "", vars[:question]
  end

  test "action_group_cta template var in digest_context_vars" do
    ctx = @user_context.merge(
      action_groups: [
        { id: 1, name: "Housing Reform", description: "Test", member_count: 0, url: "https://garryslist.org/action_groups/1" }
      ],
      joined_action_group_ids: []
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    vars = builder.send(:digest_context_vars)

    assert vars.key?(:action_group_cta)
    assert_includes vars[:action_group_cta], "Action Group CTA"
  end

  # --- Word count ---

  test "format section specifies 100-250 word count" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]
    assert_includes system, "65-160 words total"
  end

  # --- Subscriber pitch ---

  test "includes membership pitch for no_membership users with apply_url" do
    no_membership_context = @user_context.merge(membership_status: "no_membership")
    builder = DigestPromptBuilder.new(
      user_context: no_membership_context,
      posts: @posts,
      apply_url: "https://garryslist.org/membership"
    )
    system = builder.build[:system]

    assert_includes system, "MEMBERSHIP PITCH"
    assert_includes system, "ready to go deeper"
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

    assert_includes system, "FINISH APPLICATION"
    assert_includes system, "haven't finished your application"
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

  # --- Frequency ---

  test "frequency: weekly produces weekly language" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts, frequency: "weekly")
    result = builder.build

    assert_includes result[:system], "weekly personal email"
    assert_includes result[:user_message], "This week's posts"
  end

  test "frequency: daily produces daily language" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts, frequency: "daily")
    result = builder.build

    assert_includes result[:system], "daily personal email"
    assert_includes result[:user_message], "Today's posts"
  end

  # --- Relevance scores ---

  test "relevance label appears in user message for posts with relevance_score" do
    posts_with_relevance = [
      @posts.first.merge(relevance_score: 0.6),
      { id: 2, title: "Other Post", url: "https://garryslist.org/posts/2",
        channels: [], user_has_read: false, user_channel_match: [],
        relevance_score: 0.3 },
      { id: 3, title: "Low Post", url: "https://garryslist.org/posts/3",
        channels: [], user_has_read: false, user_channel_match: [],
        relevance_score: 0.1 }
    ]

    builder = DigestPromptBuilder.new(user_context: @user_context, posts: posts_with_relevance)
    msg = builder.build[:user_message]

    assert_includes msg, "Relevance: high"
    assert_includes msg, "Relevance: medium"
    assert_includes msg, "Relevance: low"
  end

  test "relevance label is absent when no relevance_score on post" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    refute_includes msg, "Relevance:"
  end

  # --- Digest count ---

  test "digest_count appears in user message when present" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    msg = builder.build[:user_message]

    assert_includes msg, "Digests sent so far: 12"
  end

  test "digest_count is omitted when not in context" do
    ctx_without_count = @user_context.except(:digest_count)
    builder = DigestPromptBuilder.new(user_context: ctx_without_count, posts: @posts)
    msg = builder.build[:user_message]

    refute_includes msg, "Digests sent so far"
  end

  # ─── engagement style directive ───────────────────────────

  test "system prompt includes engagement directive when present in context" do
    ctx = @user_context.merge(engagement_directive: "## Engagement Style\nBe warm and thoughtful.")
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "## Engagement Style"
    assert_includes system, "Be warm and thoughtful."
  end

  test "system prompt does not include engagement section when absent from context" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    refute_includes system, "## Engagement Style"
  end

  # ─── expertise guidance ───────────────────────────────────
  #
  # expertise_guidance_section decision tree:
  #   ├─ "novice" → context clause guidance (BAD/GOOD examples)
  #   ├─ "operator" → insider tone guidance
  #   └─ else (engaged/nil) → nil

  test "expertise_guidance_section returns context guidance for novice" do
    ctx = @user_context.merge(expertise_level: "novice")
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    section = builder.send(:expertise_guidance_section)

    assert_not_nil section
    assert_includes section, "NEW to Bay Area/California politics"
    assert_includes section, "ONE brief clause of context"
    assert_includes section, "BAD"
    assert_includes section, "GOOD"
  end

  test "expertise_guidance_section returns nil for engaged" do
    ctx = @user_context.merge(expertise_level: "engaged")
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)

    assert_nil builder.send(:expertise_guidance_section)
  end

  test "expertise_guidance_section returns insider guidance for operator" do
    ctx = @user_context.merge(expertise_level: "operator")
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    section = builder.send(:expertise_guidance_section)

    assert_not_nil section
    assert_includes section, "political INSIDER"
    assert_includes section, "Skip explainers"
  end

  test "system prompt includes expertise guidance when expertise_level is novice" do
    ctx = @user_context.merge(expertise_level: "novice")
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "## Expertise Guidance"
    assert_includes system, "NEW to Bay Area/California politics"
  end

  # ─── word limits ──────────────────────────────────────────

  test "format section specifies reduced word count" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    assert_includes system, "65-160 words total"
    assert_includes system, "Under 100 is ideal"
  end

  # ─── WritingContext integration ──────────────────────────

  test "uses WritingContext email_digest when available" do
    ENV.delete("DISABLE_WRITING_CONTEXTS")  # re-enable for this test
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    # WritingContext fixture has full content with template vars interpolated
    assert_includes system, "Garry Tan writing a daily personal email"
    assert_includes system, "matchmaking"
    # Universal sections still present
    assert_includes system, "## Accuracy"
    assert_includes system, "## Format"
  end

  test "interpolates template vars in WritingContext" do
    ENV.delete("DISABLE_WRITING_CONTEXTS")  # re-enable for this test
    builder = DigestPromptBuilder.new(
      user_context: @user_context,
      posts: @posts
    )
    system = builder.build[:system]

    # Template vars should be interpolated
    refute_includes system, "{{frequency}}"
    refute_includes system, "{{author_name}}"
  end

  test "falls back to hardcoded content when no WritingContext" do
    # DISABLE_WRITING_CONTEXTS is already set in setup
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    system = builder.build[:system]

    # Should use the hardcoded identity + structure + examples
    assert_includes system, "Garry Tan writing a daily personal email"
    assert_includes system, "ARTICLE SELECTION (5 articles max"
    assert_includes system, "## Example emails"
  end

  # ─── Previous subjects dedup ──────────────────────────────

  test "previous subjects section appears in user message when present" do
    ctx = @user_context.merge(
      previous_subjects: [
        { subject: "Grandpa Vicha leads the charge", date: "Mar 28" },
        { subject: "Housing bill advances in committee", date: "Mar 21" }
      ]
    )
    builder = DigestPromptBuilder.new(user_context: ctx, posts: @posts)
    user_message = builder.build[:user_message]

    assert_includes user_message, "Previous digest subjects sent to this user (DO NOT REUSE)"
    assert_includes user_message, "Grandpa Vicha leads the charge"
    assert_includes user_message, "Housing bill advances in committee"
    assert_includes user_message, "DIFFERENT lead story"
  end

  test "previous subjects section omitted when not present" do
    builder = DigestPromptBuilder.new(user_context: @user_context, posts: @posts)
    user_message = builder.build[:user_message]

    refute_includes user_message, "Previous digest subjects"
  end
end
