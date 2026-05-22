module ChatTools
  # The operator-facing entry point: takes a plain-English editing instruction,
  # runs ChangeSetAgentService server-side (lookup + propose loop), and returns
  # the proposed change set for preview. This keeps all agent logic in GL —
  # hosted-gbrain just forwards the operator's text over MCP.
  class ProposeChangeSetFromInstructionTool < BaseTool
    include RateLimiter

    def self.name = "propose_change_set_from_instruction"
    def self.terminal? = true

    # Each propose call runs an LLM agent loop (Anthropic spend) and can
    # queue a change set. The MCP controller's 120 req/min is IP-level;
    # these are the per-caller guards (Brad security audit): a bound on
    # instruction size and a per-operator propose rate. A human operator
    # forwarding edits does a handful per minute at most — the hourly cap
    # is the abuse bound, hard-stopping a runaway caller's Anthropic spend.
    MAX_INSTRUCTION_BYTES = 8_192
    MAX_PROPOSALS_PER_HOUR = 120

    def self.description
      "Turn a plain-English Garry's List editing instruction into a proposed " \
      "change set. Runs the server-side agent (looks up IDs, builds the typed " \
      "ops, persists the proposal). Returns the change set id + a numbered op " \
      "preview. Does NOT apply it — the operator applies via apply_change_set."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          instruction: { type: "string", description: "the operator's plain-English request" },
          source: { type: "string", description: "e.g. 'hosted-gbrain'" }
        },
        required: %w[instruction]
      }
    end

    def call(input)
      instruction = input["instruction"].to_s.strip
      return "Error: instruction is required." if instruction.blank?
      if instruction.bytesize > MAX_INSTRUCTION_BYTES
        return "Error: instruction too long (#{instruction.bytesize} bytes; " \
               "max #{MAX_INSTRUCTION_BYTES}). Split it into smaller requests."
      end
      # Per-operator budget. RateLimiter keys on @user.id (each ApiKey is
      # minted for a user, so per-user ≈ per-key). No user (console/rake)
      # → unbounded, same as every other RateLimiter caller.
      if user&.id
        begin
          check_rate_limit!("propose_change_set", max_per_hour: MAX_PROPOSALS_PER_HOUR)
        rescue RateLimiter::LimitExceeded
          return "Error: too many proposals (max #{MAX_PROPOSALS_PER_HOUR}/hour). " \
                 "Wait a moment and retry."
        end
      end

      result = ChangeSetAgentService.new(
        operator: user,
        source: input["source"].presence || "hosted-gbrain"
      ).propose(instruction)

      cs_id = result[:change_set_id]
      unless cs_id
        return "The agent could not produce a change set. Tool calls: " \
               "#{result[:tool_calls].inspect}. Rephrase the instruction with " \
               "specific names/ids."
      end

      ChangeSetPreview.render(ChangeSet.find(cs_id))
    end
  end
end
