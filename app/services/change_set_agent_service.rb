# Turns a plain-English editing instruction into a proposed ChangeSet.
#
# Runs Claude with exactly two tools: `lookup` (find IDs + current values) and
# `propose_change_set` (terminal — persists the proposal). The loop ends as
# soon as propose_change_set fires (it's a terminal tool). The system prompt's
# column allowlist is generated from ChangeSetOpExecutor.editable_columns_doc
# so it can never drift from EDITABLE (Q3).
#
#   ChangeSetAgentService.new(operator: user)
#     .propose("Have Govern For California endorse Matt Mahan, source https://…")
#   => { change_set_id: 42, messages: [...] }
#
class ChangeSetAgentService
  include ToolCallingLoop

  MAX_ITERATIONS = 8
  MAX_TOKENS = 8_192

  def initialize(operator:, source: "agent", llm: nil)
    @operator = operator
    @source = source
    @llm = llm || AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
  end

  def propose(instruction)
    @instruction = instruction.to_s
    messages = [{ role: :user, content: @instruction }]

    tool_events = []
    result = run_tool_loop(messages) do |ev|
      tool_events << ev if ev[:type] == :tool_result
    end

    cs_id = extract_change_set_id(tool_events)
    log_cost(tool_events)

    {
      change_set_id: cs_id,
      assistant_messages: assistant_texts(tool_events, result),
      tool_calls: tool_events.map { |t| t[:name] }
    }
  end

  # --- ToolCallingLoop interface ---

  def tool_classes
    [ChatTools::LookupTool, ChatTools::DescribeTableTool,
     ChatTools::FetchUrlTool, ChatTools::ProposeChangeSetTool]
  end

  def loop_system_prompt
    <<~PROMPT
      You convert a Garry's List operator's plain-English editing instruction
      into ONE proposed change set.

      Workflow:
      1. Use `lookup` to find the IDs + current values of the voter-guide
         records (Person/Candidacy/Organization/Race/Election). Never guess
         an id — always look it up.
         For ANY table outside that core (action_groups, newsrooms, posts,
         articles, etc.), call `describe_table` on it FIRST to confirm its
         real column names. Same instruction: never invent a column name.
      2. If the instruction names a new org/person by a URL (e.g. "add
         Blueprint S.F. https://…"), call `fetch_url` on that URL to get
         the name, description, and website.
         If the instruction ALREADY contains an explicit image URL — an
         image the operator uploaded into the chat — use that URL directly
         as logo_url (orgs) or photo_url (people); do not fetch_url for it.
         Otherwise omit the image field.
      3. Build an ordered ops list. For brand-new rows that other ops reference,
         use {"ref": <op index>} for the foreign key.
      4. ALWAYS finish by calling `propose_change_set` exactly once with the
         full ops list, a short summary, source #{@source.inspect}, and the
         operator's original instruction. Even if `fetch_url` failed or
         returned little, still propose — use the name and URL from the
         instruction and leave unknown fields blank for the operator to fill
         in on the confirmation card. Never end your turn with only a question
         or a summary: the operator needs the proposed change set. Do not
         apply it — the operator applies it themselves.

      Column names must be EXACT (e.g. website_url, not website) — use the
      table/column reference below. Never invent a column name.

      Endorsement entry shape (candidacies.endorsements and
      ballot_measures.endorsements are arrays of these — use these keys
      EXACTLY, especially org_id, not organization_id):
        { "org_id": <integer org id>, "org_name": "<org name>",
          "position": "endorse", "source_url": "<url>" }
      When upserting an endorsement use match_key "org_id".

      #{ChangeSetOpExecutor.editable_columns_doc}
    PROMPT
  end

  def loop_llm_client = @llm
  def loop_user = @operator
  def loop_max_iterations = MAX_ITERATIONS
  def loop_max_tokens = MAX_TOKENS
  def loop_thinking_config = { type: "enabled", budget_tokens: 4_096 }

  def build_tool_instance(tool_class)
    tool_class.new(user: @operator)
  end

  private

  def extract_change_set_id(events)
    Array(events).reverse_each do |entry|
      next unless entry[:name] == "propose_change_set"
      if entry[:result].to_s =~ /Proposed change_set (\d+)/
        return Regexp.last_match(1).to_i
      end
    end
    nil
  end

  def assistant_texts(events, result)
    Array(events)
      .map { |t| "#{t[:name]}(#{t[:input].to_json[0, 120]}) → #{t[:result].to_s[0, 200]}" }
      .tap { |a| a << result[:content] if result[:content].present? }
  end

  def log_cost(events)
    AhoyEvent.create!(
      name: "change_set_agent.proposed",
      properties: {
        source: @source,
        operator_id: @operator&.id,
        tool_calls: Array(events).size,
        instruction: @instruction.to_s[0, 500]
      }
    )
  rescue StandardError => e
    Rails.logger.warn("[ChangeSetAgentService] cost log failed: #{e.message}")
  end
end
