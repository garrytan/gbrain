module ChatTools
  # Reverts an applied change set by replaying its captured inverse ops.
  class RevertChangeSetTool < BaseTool
    def self.name = "revert_change_set"
    def self.terminal? = true

    def self.description
      "Revert an applied change set by id. Replays the captured inverse ops " \
      "in one transaction. Deleted rows are restored at their original id " \
      "when free, otherwise at a new id with children rewired. " \
      "Requires the `change_sets:write` scope — not exposed over MCP; the " \
      "operator-confirm path (Api::ChangeSetsController) is the only caller."
    end

    def self.input_schema
      { type: "object", properties: { id: { type: "integer" } }, required: %w[id] }
    end

    def call(input)
      cs = ChangeSet.find_by(id: input["id"])
      return "Error: change_set #{input['id']} not found." unless cs
      return "Error: change_set #{cs.id} is #{cs.status}, not applied." unless cs.status == "applied"

      cs.revert!(operator: user)
      "Reverted change_set #{cs.id}."
    rescue => e
      "Error reverting change_set #{cs&.id}: #{e.class}: #{e.message}"
    end
  end
end
