# Shared formatting of user profiles for LLM prompts.
#
# Two format levels:
#   compact: admin_summary + city + issues_selected (~100 tokens)
#   full:    above + essays + memories + political_profile (~300 tokens)
module UserProfileFormatter
  extend ActiveSupport::Concern

  def format_profile_compact(user)
    m = user.membership
    s = user.applicant_screening
    lines = []
    lines << "#{user.name} (ID:#{user.id})"
    lines << "  Location: #{[user.city, user.state].compact.join(', ')}"
    lines << "  Summary: #{s&.admin_summary}" if s&.admin_summary.present?
    lines << "  Issues: #{m&.civic_issues_selected&.join(', ')}" if m&.civic_issues_selected.present?
    lines.join("\n")
  end

  def format_profile_full(user)
    m = user.membership
    s = user.applicant_screening
    pol = user.try(:political_profile)
    lines = [format_profile_compact(user)]
    lines << "  Civic issues: #{m.civic_issues}" if m&.civic_issues.present?
    lines << "  Most broken: #{m.most_broken}" if m&.most_broken.present?
    lines << "  Grew up: #{m.grew_up}" if m&.grew_up.present?
    if pol&.issue_positions.present?
      pol.issue_positions.each do |ip|
        lines << "  Position: #{ip['issue']}: #{ip['stance']}"
      end
    end
    groups = user.action_groups.map(&:name)
    lines << "  Action groups: #{groups.join(', ')}" if groups.any?
    mems = user.memories.select { |mem| !mem.superseded }.sort_by { |mem| -(mem.confidence || 0) }.first(5)
    if mems.any?
      mems.each { |mem| lines << "  Memory: #{mem.content}" }
    end
    lines.join("\n")
  end
end
