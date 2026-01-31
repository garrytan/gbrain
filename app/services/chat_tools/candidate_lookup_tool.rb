module ChatTools
  class CandidateLookupTool < BaseTool
    def self.name
      "lookup_candidate"
    end

    def self.description
      "Search for information about a candidate by name. Optionally filter by race. Returns candidate details including Garry's List endorsement status and reasoning."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "The candidate's name (partial match supported)"
          },
          race: {
            type: "string",
            description: "Optional: Filter by race name (e.g., 'Mayor', 'Supervisor District 6')"
          }
        },
        required: ["name"]
      }
    end

    def call(input)
      name = input["name"]
      race_filter = input["race"]

      return "Please provide a candidate name to search for." if name.blank?

      candidates = Candidate.where("candidates.name ILIKE ?", "%#{ActiveRecord::Base.sanitize_sql_like(name)}%")
      candidates = candidates.joins(:race).where("races.name ILIKE ?", "%#{ActiveRecord::Base.sanitize_sql_like(race_filter)}%") if race_filter.present?

      if candidates.empty?
        return "No candidates found matching '#{name}'#{race_filter ? " in race '#{race_filter}'" : ""}."
      end

      candidates.map do |candidate|
        build_candidate_response(candidate)
      end.join("\n\n---\n\n")
    end

    private

    def build_candidate_response(candidate)
      lines = []
      lines << "**#{candidate.name}**"
      lines << "Race: #{candidate.race.name} (#{candidate.race.election.name})"
      lines << "Party: #{candidate.party}" if candidate.party.present?
      lines << "Garry's List: #{format_endorsement(candidate.gl_endorsement)}"

      if candidate.endorsement_reasoning.present?
        lines << ""
        lines << "**Why:** #{candidate.endorsement_reasoning}"
      end

      if candidate.positions.present?
        lines << ""
        lines << "**Positions:**"
        candidate.positions.each do |issue, stance|
          lines << "- #{issue.humanize}: #{stance}"
        end
      end

      if candidate.bio_summary.present?
        lines << ""
        lines << "**Bio:** #{candidate.bio_summary}"
      end

      lines << "Website: #{candidate.campaign_url}" if candidate.campaign_url.present?

      lines.join("\n")
    end

    def format_endorsement(endorsement)
      case endorsement
      when "endorsed" then "✅ ENDORSED"
      when "not_endorsed" then "❌ Not Endorsed"
      else "No position"
      end
    end
  end
end
