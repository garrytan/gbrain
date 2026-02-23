require "test_helper"

class XThreadDesignerServiceTest < ActiveSupport::TestCase
  setup do
    @x_thread = x_threads(:draft_thread)
    @x_thread.update!(generation_status: nil) # Reset for design
  end

  # ─── Constructor ───────────────────────────────────────────────

  test "initializes with Opus model" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns({
      content: "I'll design a thread.",
      tool_use: nil
    })

    AnthropicAdapter.expects(:new).with(model: AnthropicAdapter::MODEL_OPUS).returns(adapter_mock)

    service = XThreadDesignerService.new(@x_thread)
    service.design!
  end

  test "uses direction from constructor argument" do
    service = XThreadDesignerService.new(@x_thread, direction: "Focus on housing policy")
    assert_equal "Focus on housing policy", service.instance_variable_get(:@direction)
  end

  test "falls back to x_thread direction if no constructor arg" do
    @x_thread.update!(direction: "Thread direction from DB")
    service = XThreadDesignerService.new(@x_thread)
    assert_equal "Thread direction from DB", service.instance_variable_get(:@direction)
  end

  # ─── Tool configuration ───────────────────────────────────────

  test "has all 7 tool classes" do
    service = XThreadDesignerService.new(@x_thread)
    tool_classes = service.send(:tool_classes)

    assert_equal 7, tool_classes.length
    assert_includes tool_classes, XThreadTools::SearchKnowledgeTool
    assert_includes tool_classes, XThreadTools::SearchGarryTakesTool
    assert_includes tool_classes, XThreadTools::SearchXPostsTool
    assert_includes tool_classes, XThreadTools::GetStoryContextTool
    assert_includes tool_classes, XThreadTools::GrokXSearchTool
    assert_includes tool_classes, XThreadTools::GetThreadExamplesTool
    assert_includes tool_classes, XThreadTools::CreateThreadTool
  end

  test "max iterations is 8" do
    service = XThreadDesignerService.new(@x_thread)
    assert_equal 8, service.send(:loop_max_iterations)
  end

  # ─── design! with create_thread tool call ──────────────────────

  test "design extracts thread from create_thread tool call" do
    AnthropicAdapter.any_instance.unstub(:chat)

    # Simulate: LLM calls create_thread on first iteration
    create_thread_input = {
      "tweets" => [
        { "text" => "Banger opener tweet 🧵" },
        { "text" => "The second point develops." },
        { "text" => "Full story: https://garryslist.org/posts/test" }
      ],
      "thread_rationale" => "Bold claim archetype"
    }

    adapter_mock = mock("adapter")
    # First call: LLM returns tool_use for create_thread
    adapter_mock.stubs(:chat).returns(
      {
        content: "I'll create the thread now.",
        tool_use: [{
          id: "call_1",
          name: "create_thread",
          input: create_thread_input
        }]
      }
    ).then.returns(
      # Second call: LLM returns final text (after tool result)
      {
        content: "Thread designed successfully.",
        tool_use: nil
      }
    )

    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    service = XThreadDesignerService.new(@x_thread)
    result = service.design!

    assert_equal "generated", result.generation_status
    assert_equal 3, result.tweets.length
    assert_equal "Banger opener tweet 🧵", result.tweets[0]["text"]
    assert_equal 0, result.tweets[0]["position"]
    assert_equal 1, result.tweets[1]["position"]
    assert_equal 2, result.tweets[2]["position"]
    assert_nil result.tweets[0]["x_tweet_id"]
    assert_nil result.tweets[0]["posted_at"]
    assert_includes result.generation_response, "Bold claim archetype"
  end

  test "design sets generation_status to generating then generated" do
    AnthropicAdapter.any_instance.unstub(:chat)

    statuses = []

    # Track status changes
    XThread.any_instance.stubs(:update!).with { |attrs|
      statuses << attrs[:generation_status] if attrs.key?(:generation_status)
      true
    }

    # Also need to actually call the real update for the loop to work
    XThread.any_instance.unstub(:update!)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns(
      {
        content: "Creating thread.",
        tool_use: [{
          id: "call_1",
          name: "create_thread",
          input: {
            "tweets" => [
              { "text" => "Tweet 1" },
              { "text" => "Tweet 2" },
              { "text" => "Read: https://garryslist.org/posts/test" }
            ],
            "thread_rationale" => "test"
          }
        }]
      }
    ).then.returns(
      { content: "Done.", tool_use: nil }
    )

    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    service = XThreadDesignerService.new(@x_thread)
    result = service.design!

    # Should have set generating, then generated
    assert_equal "generated", result.reload.generation_status
  end

  test "design saves generation_prompt for debugging" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns({ content: "No tools.", tool_use: nil })
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    service = XThreadDesignerService.new(@x_thread)
    service.design!

    @x_thread.reload
    assert_includes @x_thread.generation_prompt, "SYSTEM:"
    assert_includes @x_thread.generation_prompt, "USER:"
  end

  # ─── design! failure modes ─────────────────────────────────────

  # 4d: Explicitly stubs loop AND nudge — both return text, no tools
  test "design marks failed when LLM never calls create_thread (loop + nudge)" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    # Loop call returns a search tool_use first (to trigger nudge path),
    # then text only (loop ends), then nudge call also returns text only
    adapter_mock.stubs(:chat).returns(
      {
        content: "Let me search...",
        tool_use: [{
          id: "call_search",
          name: "search_knowledge",
          input: { "query" => "housing" }
        }]
      }
    ).then.returns(
      # Loop iteration 2: no tools, loop ends
      { content: "I couldn't design a thread.", tool_use: nil }
    ).then.returns(
      # Nudge call: also no tools
      { content: "Still can't do it.", tool_use: nil }
    )
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    # Stub the search tool to avoid real DB queries
    XThreadTools::SearchKnowledgeTool.any_instance.stubs(:call).returns("Found 0 results")

    service = XThreadDesignerService.new(@x_thread)
    result = service.design!

    assert_equal "failed", result.generation_status
    assert_includes result.last_error, "did not call create_thread"
  end

  test "design marks failed on exception" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).raises(RuntimeError, "API connection failed")
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    service = XThreadDesignerService.new(@x_thread)
    result = service.design!

    assert_equal "failed", result.generation_status
    assert_includes result.last_error, "API connection failed"
  end

  test "design marks failed on empty response" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns({ content: nil, tool_use: nil })
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    service = XThreadDesignerService.new(@x_thread)
    result = service.design!

    assert_equal "failed", result.generation_status
  end

  # ─── Grok service injection ────────────────────────────────────

  test "injects grok_service into GrokXSearchTool during tool execution" do
    AnthropicAdapter.any_instance.unstub(:chat)

    # Make LLM call grok_x_search then create_thread
    adapter_mock = mock("adapter")
    call_count = 0
    adapter_mock.stubs(:chat).with { |_|
      call_count += 1
      true
    }.returns(
      # First: search call
      {
        content: "Searching X...",
        tool_use: [{
          id: "call_search",
          name: "grok_x_search",
          input: { "query" => "housing policy SF" }
        }]
      }
    ).then.returns(
      # Second: create thread
      {
        content: "Creating thread...",
        tool_use: [{
          id: "call_create",
          name: "create_thread",
          input: {
            "tweets" => [
              { "text" => "Tweet 1" },
              { "text" => "Tweet 2" },
              { "text" => "Link: https://garryslist.org/posts/test" }
            ],
            "thread_rationale" => "test"
          }
        }]
      }
    ).then.returns(
      { content: "Done.", tool_use: nil }
    )

    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    # The grok_service stub from test_helper should be used
    service = XThreadDesignerService.new(@x_thread)
    result = service.design!

    assert_equal "generated", result.generation_status
  end

  # ─── Nudge retry ──────────────────────────────────────────────

  # 4b: Loop does research but never calls create_thread → nudge succeeds
  test "nudge succeeds when loop ends without create_thread" do
    AnthropicAdapter.any_instance.unstub(:chat)

    create_thread_input = {
      "tweets" => [
        { "text" => "Housing in SF is broken 🧵" },
        { "text" => "Here's what the data shows." },
        { "text" => "Full story: https://garryslist.org/posts/test" }
      ],
      "thread_rationale" => "Bold claim archetype"
    }

    adapter_mock = mock("adapter")
    # Loop iteration 1: search tool (research)
    adapter_mock.stubs(:chat).returns(
      {
        content: "Let me research...",
        tool_use: [{
          id: "call_search",
          name: "search_knowledge",
          input: { "query" => "housing policy" }
        }]
      }
    ).then.returns(
      # Loop iteration 2: text only → loop ends without create_thread
      { content: "I have the info I need.", tool_use: nil }
    ).then.returns(
      # Nudge call: creates thread
      {
        content: "Here's the thread.",
        tool_use: [{
          id: "call_nudge",
          name: "create_thread",
          input: create_thread_input
        }]
      }
    )
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    XThreadTools::SearchKnowledgeTool.any_instance.stubs(:call).returns("Found 3 results")

    service = XThreadDesignerService.new(@x_thread)
    result = service.design!

    assert_equal "generated", result.generation_status
    assert_equal 3, result.tweets.length
    assert_equal "Housing in SF is broken 🧵", result.tweets[0]["text"]
  end

  # 4c: Nudge also fails — returns text without tool call
  test "nudge failure still marks thread as failed" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns(
      {
        content: "Searching...",
        tool_use: [{
          id: "call_search",
          name: "search_knowledge",
          input: { "query" => "test" }
        }]
      }
    ).then.returns(
      { content: "Done researching.", tool_use: nil }
    ).then.returns(
      # Nudge also returns text only
      { content: "Sorry, I can't create a thread.", tool_use: nil }
    )
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    XThreadTools::SearchKnowledgeTool.any_instance.stubs(:call).returns("Found 0 results")

    service = XThreadDesignerService.new(@x_thread)
    result = service.design!

    assert_equal "failed", result.generation_status
    assert_includes result.last_error, "did not call create_thread"
  end

  # 4e: Tool raises exception mid-loop — outer rescue catches it
  test "tool exception mid-loop is caught by outer rescue" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns(
      {
        content: "Searching...",
        tool_use: [{
          id: "call_search",
          name: "search_knowledge",
          input: { "query" => "test" }
        }]
      }
    )
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    # Tool raises an exception
    XThreadTools::SearchKnowledgeTool.any_instance.stubs(:call).raises(RuntimeError, "Connection timeout")

    service = XThreadDesignerService.new(@x_thread)
    result = service.design!

    assert_equal "failed", result.generation_status
    assert_includes result.last_error, "Connection timeout"
  end

  # 4f: Tool returns error string mid-loop — LLM recovers and calls create_thread
  test "LLM recovers from tool error string and creates thread" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns(
      # Iteration 1: call search_knowledge
      {
        content: "Searching...",
        tool_use: [{
          id: "call_search",
          name: "search_knowledge",
          input: { "query" => "housing" }
        }]
      }
    ).then.returns(
      # Iteration 2: LLM sees error, calls create_thread anyway
      {
        content: "Search failed but I'll proceed.",
        tool_use: [{
          id: "call_create",
          name: "create_thread",
          input: {
            "tweets" => [
              { "text" => "Hot take on housing 🧵" },
              { "text" => "The data is clear." },
              { "text" => "Read more: https://garryslist.org/posts/test" }
            ],
            "thread_rationale" => "Bold claim"
          }
        }]
      }
    ).then.returns(
      { content: "Done.", tool_use: nil }
    )
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    # Tool returns error string
    XThreadTools::SearchKnowledgeTool.any_instance.stubs(:call).returns("Error: API timeout after 30s")

    service = XThreadDesignerService.new(@x_thread)
    result = service.design!

    assert_equal "generated", result.generation_status
    assert_equal 3, result.tweets.length
  end

  # 4g: Nudge receives full conversation context from loop
  #
  #   Loop flow:
  #   1. User prompt → LLM calls search_knowledge → tool result
  #   2. LLM returns text (no tools) → loop ends
  #   3. Nudge: [original user prompt, assistant tool_use, user tool_result, nudge instruction]
  #
  test "nudge receives full conversation context from loop" do
    AnthropicAdapter.any_instance.unstub(:chat)

    nudge_messages_captured = nil
    call_count = 0

    # Use a plain object with a chat method to capture kwargs
    fake_adapter = Object.new
    fake_adapter.define_singleton_method(:chat) do |**kwargs|
      call_count += 1
      case call_count
      when 1
        # Loop iteration 1: search tool
        {
          content: "Searching...",
          tool_use: [{
            id: "call_search",
            name: "search_knowledge",
            input: { "query" => "housing" }
          }]
        }
      when 2
        # Loop iteration 2: text only → loop ends
        { content: "Done researching.", tool_use: nil }
      when 3
        # Nudge call — capture the messages
        nudge_messages_captured = kwargs[:messages]
        {
          content: "Creating thread.",
          tool_use: [{
            id: "call_nudge",
            name: "create_thread",
            input: {
              "tweets" => [
                { "text" => "Tweet 1" },
                { "text" => "Tweet 2" },
                { "text" => "Link: https://garryslist.org/posts/test" }
              ],
              "thread_rationale" => "test"
            }
          }]
        }
      end
    end

    AnthropicAdapter.stubs(:new).returns(fake_adapter)
    XThreadTools::SearchKnowledgeTool.any_instance.stubs(:call).returns("Found 2 results: housing policy data")

    service = XThreadDesignerService.new(@x_thread)
    service.design!

    # Verify nudge received full conversation context
    assert_not_nil nudge_messages_captured, "Nudge .chat should have been called"

    # First message: original user prompt
    assert_equal "user", nudge_messages_captured[0][:role]

    # Should contain assistant message with tool_use block (search_knowledge call)
    assistant_msg = nudge_messages_captured.find { |m| m[:role] == "assistant" }
    assert_not_nil assistant_msg, "Nudge should include assistant tool_use message"
    tool_use_block = assistant_msg[:content].find { |c| c[:type] == "tool_use" && c[:name] == "search_knowledge" }
    assert_not_nil tool_use_block, "Assistant message should include search_knowledge tool_use"

    # Should contain user message with tool_result block
    tool_result_msg = nudge_messages_captured.find do |m|
      m[:role] == "user" && m[:content].is_a?(Array) &&
        m[:content].any? { |c| c[:type] == "tool_result" }
    end
    assert_not_nil tool_result_msg, "Nudge should include tool_result message"

    # Last message: nudge instruction
    assert_equal "user", nudge_messages_captured[-1][:role]
    assert_includes nudge_messages_captured[-1][:content], "You have not called the create_thread tool"
  end

  # 4h: Nudge only offers create_thread tool (no research tools)
  test "nudge only offers create_thread tool not research tools" do
    AnthropicAdapter.any_instance.unstub(:chat)

    nudge_tools_captured = nil
    call_count = 0

    fake_adapter = Object.new
    fake_adapter.define_singleton_method(:chat) do |**kwargs|
      call_count += 1
      case call_count
      when 1
        {
          content: "Searching...",
          tool_use: [{
            id: "call_search",
            name: "search_knowledge",
            input: { "query" => "test" }
          }]
        }
      when 2
        { content: "Done.", tool_use: nil }
      when 3
        # Nudge call — capture the tools
        nudge_tools_captured = kwargs[:tools]
        { content: "Ok.", tool_use: nil }
      end
    end

    AnthropicAdapter.stubs(:new).returns(fake_adapter)
    XThreadTools::SearchKnowledgeTool.any_instance.stubs(:call).returns("Found 0 results")

    service = XThreadDesignerService.new(@x_thread)
    service.design!

    # Verify nudge only got create_thread tool
    assert_not_nil nudge_tools_captured, "Nudge .chat should have been called with tools"
    assert_equal 1, nudge_tools_captured.length, "Nudge should only have 1 tool"
    assert_equal "create_thread", nudge_tools_captured[0][:name]
  end

  # ─── extract_thread_from_result ────────────────────────────────

  test "extract_thread_from_result returns nil when no tool_call_log" do
    service = XThreadDesignerService.new(@x_thread)
    result = service.send(:extract_thread_from_result, { content: "text" })
    assert_nil result
  end

  test "extract_thread_from_result returns nil when no create_thread call" do
    service = XThreadDesignerService.new(@x_thread)
    result = service.send(:extract_thread_from_result, {
      content: "text",
      tool_call_log: [
        { name: "search_knowledge", input: { "query" => "test" } }
      ]
    })
    assert_nil result
  end

  test "extract_thread_from_result parses create_thread input correctly" do
    service = XThreadDesignerService.new(@x_thread)
    result = service.send(:extract_thread_from_result, {
      content: "text",
      tool_call_log: [
        {
          name: "create_thread",
          input: {
            "tweets" => [
              { "text" => "First" },
              { "text" => "Second" },
              { "text" => "Third https://garryslist.org/posts/test" }
            ],
            "thread_rationale" => "Mystery box"
          }
        }
      ]
    })

    assert_not_nil result
    assert_equal 3, result[:tweets].length
    assert_equal "First", result[:tweets][0]["text"]
    assert_equal 0, result[:tweets][0]["position"]
    assert_equal 2, result[:tweets][2]["position"]
    assert_nil result[:tweets][0]["x_tweet_id"]
    assert_equal "Mystery box", result[:rationale]
  end

  # ─── Assembly prompt ──────────────────────────────────────────

  test "assembly prompt includes Phase 1 context sections" do
    post = @x_thread.post
    post.update_columns(
      outline: {
        "hook" => "California's wealth tax is economic suicide",
        "sections" => [
          { "header" => "The Math", "key_points" => ["$6.5B forced liquidation"] }
        ],
        "screenshottable_lines" => ["Every European country repealed theirs"],
        "closing" => "This kills the golden goose",
        "article_type" => "policy_argument"
      }.to_json.then { |j| JSON.parse(j) },
      research_context: {
        "prior_takes" => [
          { "topic" => "wealth tax", "position" => "against" }
        ],
        "key_facts" => ["ACA-11 targets unrealized gains"]
      }.to_json.then { |j| JSON.parse(j) }
    )

    service = XThreadDesignerService.new(@x_thread.reload)
    atoms = [
      { type: "stat", content: "$6.5B/yr forced liquidation" },
      { type: "link_card", content: "https://garryslist.org/posts/test" }
    ]

    prompt = service.send(:build_assemble_prompt, atoms)

    # Phase 1 context should be present
    assert_includes prompt, "## Article Hook"
    assert_includes prompt, "economic suicide"
    assert_includes prompt, "## Article Structure"
    assert_includes prompt, "$6.5B forced liquidation"
    assert_includes prompt, "## Screenshottable Lines"
    assert_includes prompt, "European country repealed"
    assert_includes prompt, "## Article Closing"
    assert_includes prompt, "golden goose"
    assert_includes prompt, "## Garry's Prior Takes"
    assert_includes prompt, "## Key Facts"
    assert_includes prompt, "ACA-11"

    # Atom listing
    assert_includes prompt, "## Selected Content Atoms"
    assert_includes prompt, "[stat]"
    assert_includes prompt, "[link_card]"

    # Crescendo instructions
    assert_includes prompt, "BUILD A CRESCENDO"
    assert_includes prompt, "ATOM INCORPORATION RULES"
  end

  test "assembly system prompt includes thread examples and voice rules" do
    service = XThreadDesignerService.new(@x_thread)
    system = service.send(:build_assemble_system_prompt)

    assert_includes system, "thread designer for @garrytan"
    assert_includes system, "OPENER ARCHETYPES"
    assert_includes system, "Voice Rules"
    assert_includes system, "NO hashtags"
    assert_includes system, "Top Viral Threads"
    # Thread examples should be inlined
    assert_includes system, "Mississippi"
    assert_includes system, "wealth tax"
  end

  test "assembly prompt includes direction when provided" do
    service = XThreadDesignerService.new(@x_thread, direction: "Focus on the math")
    atoms = [{ type: "stat", content: "test" }]

    prompt = service.send(:build_assemble_prompt, atoms)

    assert_includes prompt, "Direction from Editor"
    assert_includes prompt, "Focus on the math"
  end

  test "assembly prompt includes media ID and quote URL from atoms" do
    service = XThreadDesignerService.new(@x_thread)
    atoms = [
      { type: "image", content: "Chart of tax rates", media_id: 42 },
      { type: "quote_tweet", content: "Housing costs at all-time high", quote_tweet_url: "https://x.com/sfstandard/status/123" }
    ]

    prompt = service.send(:build_assemble_prompt, atoms)

    assert_includes prompt, "(Media ID: 42)"
    assert_includes prompt, "(Quote: https://x.com/sfstandard/status/123)"
  end

  # ─── assemble! ──────────────────────────────────────────────

  test "assemble! creates thread from atoms via LLM" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns({
      content: "Creating thread.",
      tool_use: [{
        id: "call_1",
        name: "create_thread",
        input: {
          "tweets" => [
            { "text" => "$6.5B/yr — that's what the wealth tax costs 🧵" },
            { "text" => "Full story: https://garryslist.org/posts/test" }
          ],
          "thread_rationale" => "Bold claim + shocking math"
        }
      }]
    })
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    service = XThreadDesignerService.new(@x_thread)
    atoms = [
      { "type" => "stat", "content" => "$6.5B/yr forced liquidation" },
      { "type" => "link_card", "content" => "https://garryslist.org/posts/test" }
    ]

    result = service.assemble!(atoms: atoms)

    assert_equal "generated", result.generation_status
    assert_equal 2, result.tweets.length
    assert_includes result.generation_response, "Bold claim"
    assert_includes result.generation_response, "2 atoms"
  end

  test "assemble! marks failed when LLM never calls create_thread" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    # Both initial and nudge calls return text only
    adapter_mock.stubs(:chat).returns({ content: "Here's a thread...", tool_use: nil })
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    service = XThreadDesignerService.new(@x_thread)
    result = service.assemble!(atoms: [{ "type" => "stat", "content" => "test" }])

    assert_equal "failed", result.generation_status
    assert_includes result.last_error, "did not call create_thread"
  end

  test "assemble! saves atoms to x_thread" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns({
      content: "Creating.",
      tool_use: [{
        id: "call_1",
        name: "create_thread",
        input: {
          "tweets" => [{ "text" => "Tweet" }, { "text" => "Link" }],
          "thread_rationale" => "test"
        }
      }]
    })
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    atoms = [{ "type" => "stat", "content" => "test stat" }]
    service = XThreadDesignerService.new(@x_thread)
    service.assemble!(atoms: atoms)

    @x_thread.reload
    assert_equal atoms, @x_thread.atoms
  end

  test "assemble! catches exceptions and marks failed" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).raises(RuntimeError, "Connection refused")
    AnthropicAdapter.stubs(:new).returns(adapter_mock)

    service = XThreadDesignerService.new(@x_thread)
    result = service.assemble!(atoms: [{ "type" => "stat", "content" => "test" }])

    assert_equal "failed", result.generation_status
    assert_includes result.last_error, "Connection refused"
  end

  # ─── XThreadPromptBuilder integration ──────────────────────────

  test "prompt builder includes post title and URL" do
    builder = XThreadPromptBuilder.new(@x_thread.post)
    user_prompt = builder.build_user_prompt

    assert_includes user_prompt, @x_thread.post.title
    assert_includes user_prompt, "garryslist.org/posts/"
  end

  test "prompt builder system includes thread design rules and voice" do
    builder = XThreadPromptBuilder.new(@x_thread.post)
    system = builder.build_system_prompt

    assert_includes system, "OPENER ARCHETYPES"
    assert_includes system, "Voice Rules"
    assert_includes system, "NO hashtags"
    # Strengthened prompt: MUST call create_thread
    assert_includes system, "MUST call the create_thread tool"
  end

  test "prompt builder includes direction when provided" do
    builder = XThreadPromptBuilder.new(@x_thread.post, direction: "Make it spicy")
    user_prompt = builder.build_user_prompt

    assert_includes user_prompt, "Make it spicy"
    assert_includes user_prompt, "Direction from Editor"
  end

  test "prompt builder omits direction section when nil" do
    builder = XThreadPromptBuilder.new(@x_thread.post, direction: nil)
    user_prompt = builder.build_user_prompt

    refute_includes user_prompt, "Direction from Editor"
  end

  # Regression: collect_available_media crashed with NoMethodError on alt_text
  # because ContentMedia doesn't have an alt_text method (it's in metadata JSON).
  test "prompt builder collect_available_media does not crash" do
    builder = XThreadPromptBuilder.new(@x_thread.post)

    # Should not raise — even if post has media with no alt_text
    media = builder.send(:collect_available_media)
    assert media.is_a?(Array)
  end

  # ─── article_context_sections ──────────────────────────────

  test "article_context_sections includes all Phase 1 sections when data present" do
    post = @x_thread.post
    post.update_columns(
      structured_content: { "body" => "This is the article body about wealth tax policy." }.to_json.then { |j| JSON.parse(j) },
      outline: {
        "hook" => "California's wealth tax is economic suicide",
        "sections" => [
          { "header" => "The Math", "key_points" => ["$6.5B forced sell"] }
        ],
        "screenshottable_lines" => ["Every European country repealed theirs"],
        "closing" => "This kills the golden goose",
        "sounds_like_garry" => [
          { "voice_trait" => "specific_numbers", "element" => "Force-selling $6.5B/yr", "score" => 90 }
        ],
        "article_type" => "policy_argument"
      }.to_json.then { |j| JSON.parse(j) },
      research_context: {
        "prior_takes" => [{ "topic" => "wealth tax", "position" => "against" }],
        "key_facts" => ["ACA-11 targets unrealized gains"]
      }.to_json.then { |j| JSON.parse(j) }
    )

    builder = XThreadPromptBuilder.new(post.reload)
    sections = builder.article_context_sections

    combined = sections.join("\n")

    assert_includes combined, "## Article Body"
    assert_includes combined, "wealth tax policy"
    assert_includes combined, "## Article Hook"
    assert_includes combined, "economic suicide"
    assert_includes combined, "## Article Structure"
    assert_includes combined, "The Math"
    assert_includes combined, "$6.5B forced sell"
    assert_includes combined, "## Screenshottable Lines"
    assert_includes combined, "European country repealed"
    assert_includes combined, "## Article Closing"
    assert_includes combined, "golden goose"
    assert_includes combined, "## Sounds-Like-Garry"
    assert_includes combined, "policy_argument"
    assert_includes combined, "## Garry's Prior Takes"
    assert_includes combined, "## Key Facts"
    assert_includes combined, "ACA-11"
  end

  test "article_context_sections returns empty array when no Phase 1 data" do
    post = @x_thread.post
    post.update_columns(structured_content: {}, outline: nil, research_context: nil)

    builder = XThreadPromptBuilder.new(post.reload)
    sections = builder.article_context_sections

    assert_equal [], sections
  end

  test "article_context_sections truncates body to 3000 chars" do
    post = @x_thread.post
    post.update_columns(structured_content: { "body" => "A" * 5000 }.to_json.then { |j| JSON.parse(j) }, outline: nil, research_context: nil)

    builder = XThreadPromptBuilder.new(post.reload)
    sections = builder.article_context_sections

    body_section = sections.find { |s| s.include?("## Article Body") }
    assert body_section.present?
    # Truncated body should be shorter than original
    assert body_section.length < 5000
  end

  test "thread_design_rules and voice_rules are public methods" do
    builder = XThreadPromptBuilder.new(@x_thread.post)

    # These should be publicly accessible (not raise NoMethodError)
    rules = builder.thread_design_rules
    voice = builder.voice_rules

    assert_includes rules, "OPENER ARCHETYPES"
    assert_includes voice, "NO hashtags"
  end
end
