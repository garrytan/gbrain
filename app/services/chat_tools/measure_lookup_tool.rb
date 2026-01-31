module ChatTools
  class MeasureLookupTool < BaseTool
    def self.name
      "lookup_measure"
    end

    def self.description
      "Look up information about a ballot measure by its identifier (e.g., 'Prop K', 'Measure A'). Returns the measure details, Garry's List position, and reasoning."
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
      lines << "Garry's List: #{format_position(measure.gl_position)}"

      if measure.plain_english_summary.present?
        lines << ""
        lines << "**What it does:** #{measure.plain_english_summary}"
      end

      if measure.gl_reasoning.present?
        lines << ""
        lines << "**Why #{format_position_verb(measure.gl_position)}:** #{measure.gl_reasoning}"
      end

      if measure.official_summary.present?
        lines << ""
        lines << "**Official summary:** #{measure.official_summary.truncate(500)}"
      end

      lines.join("\n")
    end

    def format_position(position)
      case position
      when "yes" then "✅ VOTE YES"
      when "no" then "❌ VOTE NO"
      else "No position"
      end
    end

    def format_position_verb(position)
      case position
      when "yes" then "we support it"
      when "no" then "we oppose it"
      else "we don't have a position"
      end
    end
  end
end
