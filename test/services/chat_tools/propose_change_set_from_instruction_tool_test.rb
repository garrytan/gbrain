require "test_helper"

# The operator-facing propose entry point. The agent loop itself is covered by
# the change_set eval — this exercises the per-caller guards Brad's security
# audit asked for: a blank-instruction guard, an 8 KB size cap, and a
# per-operator propose rate limit (each propose is Anthropic spend). The rate
# limit rides the shared RateLimiter concern, so the cache-backed tests run
# inside with_caching (test env is :null_store by default).
class ChatTools::ProposeChangeSetFromInstructionToolTest < ActiveSupport::TestCase
  Tool = ChatTools::ProposeChangeSetFromInstructionTool

  setup do
    @admin = users(:admin_user)
    @tool = Tool.new(user: @admin)
    Rails.cache.clear
  end

  def stub_agent_with(result)
    agent = mock
    agent.stubs(:propose).returns(result)
    ChangeSetAgentService.stubs(:new).returns(agent)
  end

  test "a blank instruction is rejected before the agent runs" do
    assert_equal "Error: instruction is required.", @tool.call({ "instruction" => "   " })
  end

  test "an instruction over the byte cap is rejected before the agent runs" do
    oversized = "x" * (Tool::MAX_INSTRUCTION_BYTES + 1)
    result = @tool.call({ "instruction" => oversized })
    assert_match(/instruction too long/, result)
    assert_match(/max #{Tool::MAX_INSTRUCTION_BYTES}/, result)
  end

  test "the byte cap counts bytes, not characters (multibyte instruction)" do
    # A 3-byte char repeated just past the cap: under the char count, over bytes.
    multibyte = "あ" * ((Tool::MAX_INSTRUCTION_BYTES / 3) + 1)
    assert multibyte.length < Tool::MAX_INSTRUCTION_BYTES
    assert_match(/instruction too long/, @tool.call({ "instruction" => multibyte }))
  end

  test "an instruction within the cap reaches the agent and renders a preview" do
    cs = ChangeSet.create!(status: "proposed", summary: "rename",
      ops: [{ "op" => "update", "table" => "organizations", "id" => 1,
              "fields" => { "name" => "New" } }])
    agent = mock
    agent.expects(:propose).with("rename org 1").returns({ change_set_id: cs.id })
    ChangeSetAgentService.expects(:new).returns(agent)

    result = @tool.call({ "instruction" => "rename org 1" })
    assert_match(/Proposed change_set #{cs.id}/, result)
  end

  test "when the agent produces no change set the operator gets a rephrase hint" do
    stub_agent_with({ change_set_id: nil, tool_calls: [] })
    result = @tool.call({ "instruction" => "do something vague" })
    assert_match(/could not produce a change set/, result)
  end

  test "proposals over the hourly cap are rate-limited" do
    with_caching do
      stub_agent_with({ change_set_id: nil, tool_calls: [] })
      Tool::MAX_PROPOSALS_PER_HOUR.times do
        refute_match(/too many proposals/, @tool.call({ "instruction" => "go" }))
      end
      result = @tool.call({ "instruction" => "go" })
      assert_match(/too many proposals/, result)
      assert_match(/max #{Tool::MAX_PROPOSALS_PER_HOUR}\/hour/, result)
    end
  end

  test "the rate limit is per-operator — a second operator is not affected" do
    with_caching do
      stub_agent_with({ change_set_id: nil, tool_calls: [] })
      (Tool::MAX_PROPOSALS_PER_HOUR + 1).times { @tool.call({ "instruction" => "go" }) }
      assert_match(/too many proposals/, @tool.call({ "instruction" => "go" }))

      other = Tool.new(user: users(:regular_user))
      refute_match(/too many proposals/, other.call({ "instruction" => "go" }))
    end
  end
end
