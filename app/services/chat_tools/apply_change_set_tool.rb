module ChatTools
  # Applies a proposed change set. The operator (tool `user:`) is recorded as
  # applied_by — real audit identity, since each MCP caller authenticates as
  # their own user.
  class ApplyChangeSetTool < BaseTool
    def self.name = "apply_change_set"
    def self.terminal? = true

    def self.description
      "Apply a proposed change set by id. Runs every op in one transaction " \
      "and captures the inverse for revert. Pass force:true to allow a delete " \
      "whose blast radius exceeds the safety cap. " \
      "Requires the `change_sets:write` scope — not exposed over MCP; the " \
      "operator-confirm path (Api::ChangeSetsController) is the only caller."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          id: { type: "integer" },
          force: { type: "boolean" }
        },
        required: %w[id]
      }
    end

    def call(input)
      cs = ChangeSet.find_by(id: input["id"])
      return "Error: change_set #{input['id']} not found." unless cs

      cs.apply!(operator: user, allow_force: !!input["force"])
      "Applied change_set #{cs.id} (#{cs.blast_radius} rows touched). Revert with revert_change_set."
    rescue ActiveRecord::StaleObjectError
      "Error: a row changed since this was proposed (optimistic lock). Re-propose against current data."
    rescue ChangeSetOpExecutor::BlastRadiusExceeded => e
      "Refused: #{e.message}"
    rescue ChangeSetOpExecutor::NotEditable, ChangeSetOpExecutor::NotPermitted => e
      "Refused: #{e.message}"
    rescue => e
      "Error applying change_set #{cs&.id}: #{e.class}: #{e.message}"
    end
  end
end
