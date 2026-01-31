module ChatTools
  class EndorsementsLookupTool < BaseTool
    def self.name
      "get_endorsements"
    end

    def self.description
      "Get a list of Garry's List endorsements. Can filter by race or election. Returns endorsed candidates and ballot measure positions."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          race: {
            type: "string",
            description: "Optional: Filter by race name (e.g., 'Mayor', 'Supervisor')"
          },
          election: {
            type: "string",
            description: "Optional: Filter by election name"
          }
        },
        required: []
      }
    end

    def call(input)
      race_filter = input["race"]
      election_filter = input["election"]

      lines = []

      # Get endorsed candidates
      candidates = Candidate.endorsed.includes(race: :election)
      candidates = candidates.joins(:race).where("races.name ILIKE ?", "%#{ActiveRecord::Base.sanitize_sql_like(race_filter)}%") if race_filter.present?
      candidates = candidates.joins(race: :election).where("elections.name ILIKE ?", "%#{ActiveRecord::Base.sanitize_sql_like(election_filter)}%") if election_filter.present?

      if candidates.any?
        lines << "## Endorsed Candidates"
        lines << ""

        candidates.group_by { |c| c.race.election }.each do |election, election_candidates|
          lines << "### #{election.name}"
          election_candidates.each do |candidate|
            lines << "- **#{candidate.race.name}:** #{candidate.name}"
            lines << "  #{candidate.endorsement_reasoning.truncate(150)}" if candidate.endorsement_reasoning.present?
          end
          lines << ""
        end
      end

      # Get ballot measure positions
      measures = BallotMeasure.where.not(gl_position: :no_position).includes(:election)
      measures = measures.joins(:election).where("elections.name ILIKE ?", "%#{ActiveRecord::Base.sanitize_sql_like(election_filter)}%") if election_filter.present?

      if measures.any?
        lines << "## Ballot Measure Positions"
        lines << ""

        measures.group_by(&:election).each do |election, election_measures|
          lines << "### #{election.name}"
          election_measures.each do |measure|
            position = measure.gl_position == "yes" ? "YES ✅" : "NO ❌"
            lines << "- **#{measure.identifier}:** #{position} - #{measure.title}"
          end
          lines << ""
        end
      end

      if lines.empty?
        return "No endorsements found#{race_filter ? " for '#{race_filter}'" : ""}#{election_filter ? " in '#{election_filter}'" : ""}."
      end

      lines.join("\n")
    end
  end
end
