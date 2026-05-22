module ChatTools
  # Lists recent change sets (audit log). Optional status filter.
  class ListChangeSetsTool < BaseTool
    def self.name = "list_change_sets"

    def self.description
      "List recent change sets (most recent first). Optional status filter: " \
      "proposed|applied|rejected|reverted."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          status: { type: "string", enum: ChangeSet::STATUSES },
          limit: { type: "integer" }
        },
        required: []
      }
    end

    def call(input)
      scope = ChangeSet.order(created_at: :desc)
      scope = scope.where(status: input["status"]) if input["status"].present?
      scope = scope.limit([(input["limit"] || 20).to_i, 100].min)

      rows = scope.map do |cs|
        "##{cs.id} [#{cs.status}] #{cs.summary.to_s[0, 60]} " \
        "(#{Array(cs.ops).size} ops, src=#{cs.source}, #{cs.created_at.to_date})"
      end
      rows.any? ? rows.join("\n") : "No change sets."
    end
  end
end
