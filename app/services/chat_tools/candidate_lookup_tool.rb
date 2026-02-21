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

      people = Person.where("people.name ILIKE ?", "%#{ActiveRecord::Base.sanitize_sql_like(name)}%")
                     .includes(candidacies: { race: :election })

      if race_filter.present?
        sanitized_race = ActiveRecord::Base.sanitize_sql_like(race_filter)
        people = people.joins(candidacies: :race).where("races.name ILIKE ?", "%#{sanitized_race}%").distinct
      end

      if people.empty?
        return "No candidates found matching '#{name}'#{race_filter ? " in race '#{race_filter}'" : ""}."
      end

      people.map do |person|
        candidacies = person.candidacies.includes(race: :election)
        if race_filter.present?
          sanitized_race = ActiveRecord::Base.sanitize_sql_like(race_filter)
          candidacies = candidacies.joins(:race).where("races.name ILIKE ?", "%#{sanitized_race}%")
        end
        build_person_response(person, candidacies)
      end.join("\n\n---\n\n")
    end

    private

    def build_person_response(person, candidacies)
      lines = []
      lines << "**#{person.name}**"
      lines << "Party: #{person.party.humanize}" if person.party.present?

      if person.bio.present?
        lines << ""
        lines << "**Bio:** #{person.bio}"
      end

      lines << "Website: #{person.website}" if person.website.present?

      candidacies.each do |candidacy|
        lines << ""
        lines << "Race: #{candidacy.race.name} (#{candidacy.race.election.name})"
        lines << "Garry's List: #{format_endorsement(candidacy.gl_endorsement)}"

        if candidacy.gl_reasoning.present?
          lines << ""
          lines << "**Why:** #{candidacy.gl_reasoning}"
        end

        if candidacy.policy_positions.present?
          lines << ""
          lines << "**Positions:**"
          candidacy.policy_positions.each do |issue, stance|
            lines << "- #{issue.humanize}: #{stance}"
          end
        end

        lines << "Campaign: #{candidacy.campaign_website}" if candidacy.campaign_website.present?
      end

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
