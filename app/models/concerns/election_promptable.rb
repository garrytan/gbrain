# Generates structured text for LLM context about an election.
#
# Usage:
#   election.to_prompt_text            # General context
#   election.to_prompt_text(user: u)   # User-specific (district-filtered races)
#
module ElectionPromptable
  extend ActiveSupport::Concern

  def to_prompt_text(user: nil)
    lines = []
    days = (date - Date.current).to_i

    lines << "# #{name}"
    lines << "Date: #{date.strftime('%B %-d, %Y')}"
    lines << countdown_text(days)
    lines << ""

    # Endorsed candidacies
    races_scope = user ? Race.for_user_ballot(self, user) : races
    endorsed = races_scope.includes(candidacies: :person)
      .flat_map(&:candidacies)
      .select(&:endorsed?)

    if endorsed.any?
      lines << "## Garry's List Endorsements"
      endorsed.each do |c|
        lines << "- #{c.person.name} for #{c.race.name}"
        lines << "  Reasoning: #{c.gl_reasoning}" if c.gl_reasoning.present?
      end
      lines << ""
    end

    # Ballot measures with positions
    measures = ballot_measures.order(:identifier)
    positioned = measures.where.not(gl_position: :no_position)

    if positioned.any?
      lines << "## Ballot Measure Positions"
      positioned.each do |m|
        lines << "- #{m.identifier}: #{m.title} — Vote #{m.gl_position_label}"
        lines << "  Reasoning: #{m.gl_reasoning}" if m.gl_reasoning.present?
      end
      lines << ""
    end

    # All races summary
    all_races = races_scope.includes(:office, candidacies: :person)
    if all_races.any?
      lines << "## Races"
      all_races.each do |r|
        candidates = r.candidacies.active.map { |c| c.person.name }.join(", ")
        lines << "- #{r.name}: #{candidates}"
      end
      lines << ""
    end

    lines.join("\n").strip
  end

  private

  def countdown_text(days)
    if days > 0
      "#{days} days until election"
    elsif days == 0
      "ELECTION DAY"
    else
      "Election was #{days.abs} days ago"
    end
  end
end
