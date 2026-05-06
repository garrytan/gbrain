module ChatTools
  class MeasureLookupTool < BaseTool
    def self.name
      "lookup_measure"
    end

    def self.description
      "Look up information about a ballot measure by its identifier (e.g., 'Prop K', 'Measure A'). Returns the measure details, AI summary, and partner-org positions (which orgs say YES, which say NO)."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          identifier: {
            type: "string",
            description: "The ballot measure identifier (e.g., 'Prop K', 'Measure A', 'Proposition 36')"
          }
        },
        required: ["identifier"]
      }
    end

    def call(input)
      identifier = input["identifier"]

      return "Please provide a ballot measure identifier to search for (e.g., 'Prop K', 'Measure A')." if identifier.blank?

      sanitized = ActiveRecord::Base.sanitize_sql_like(identifier)
      measures = BallotMeasure.where("identifier ILIKE ?", "%#{sanitized}%")
                              .or(BallotMeasure.where("title ILIKE ?", "%#{sanitized}%"))

      if measures.empty?
        return "No ballot measures found matching '#{identifier}'."
      end

      measures.map do |measure|
        build_measure_response(measure)
      end.join("\n\n---\n\n")
    end

    private

    def build_measure_response(measure)
      lines = []
      lines << "**#{measure.identifier}: #{measure.title}**"
      lines << "Election: #{measure.election.name}"

      if measure.summary.present?
        lines << ""
        lines << measure.summary
      end

      yes_orgs = measure.endorsement_orgs_for("yes")
      no_orgs  = measure.endorsement_orgs_for("no")

      if yes_orgs.any?
        lines << ""
        lines << "**Voting YES:** #{yes_orgs.join(", ")}"
      end
      if no_orgs.any?
        lines << ""
        lines << "**Voting NO:** #{no_orgs.join(", ")}"
      end

      if measure.official_summary.present?
        lines << ""
        lines << "**Official summary:** #{measure.official_summary.truncate(500)}"
      end

      lines.join("\n")
    end
  end
end
