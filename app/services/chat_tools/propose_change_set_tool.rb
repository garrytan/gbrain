module ChatTools
  # Terminal tool: persists the agent's proposed op batch as a ChangeSet in
  # `proposed` state. The operator reviews + applies it out-of-band (UI/API).
  # This tool never writes to domain tables — only creates the proposal row.
  class ProposeChangeSetTool < BaseTool
    def self.name = "propose_change_set"
    def self.terminal? = true

    def self.description
      <<~DESC
        Submit a proposed change set: an ordered list of typed DB ops the
        operator will preview and apply. Returns "Proposed change_set <id>".

        Op shapes:
          {"op":"create","table":T,"attrs":{...}}        # PK reusable as {"ref":<this op index>}
          {"op":"update","table":T,"id":I,"fields":{...}}
          {"op":"delete","table":T,"id":I,"force":false}
          {"op":"jsonb_array_upsert","table":T,"id":I,"field":F,"match_key":K,"entry":{...}}
          {"op":"jsonb_array_remove","table":T,"id":I,"field":F,"match":{...}}

        Cross-op refs: a later op may use {"ref":N} anywhere a FK/id is needed
        to mean "the PK created by op N" (0-based index into this ops array).

        #{ChangeSetOpExecutor.editable_columns_doc}
      DESC
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          summary: { type: "string" },
          source: { type: "string", description: "e.g. 'hosted-gbrain'" },
          instruction: { type: "string", description: "the operator's original english instruction" },
          ops: { type: "array", items: { type: "object" } }
        },
        required: %w[summary ops]
      }
    end

    def call(input)
      ops = input["ops"]
      return "Error: ops must be a non-empty array." unless ops.is_a?(Array) && ops.any?

      cs = ChangeSet.new(
        status: "proposed",
        summary: input["summary"],
        source: input["source"].presence || "agent",
        instruction: input["instruction"],
        ops: ops
      )
      return "Error: #{cs.errors.full_messages.join('; ')}" unless cs.save

      ChangeSetPreview.render(cs)
    end
  end
end
