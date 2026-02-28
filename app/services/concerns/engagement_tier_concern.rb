# frozen_string_literal: true

# Engagement tier directives for AI-generated content.
# Modulates tone/behavior based on admin ratings without ever revealing
# that admin notes or ratings exist.
#
# Included by: ChatResponderService, ResponsePromptBuilder, DigestContextBuilder
#
#   engagement_style_directive(user)
#        │
#        ├─ :negative → terse, professional, no proactive engagement
#        ├─ :positive → warm, thoughtful, go the extra mile
#        └─ :neutral  → nil (default behavior, no injection)
#
module EngagementTierConcern
  extend ActiveSupport::Concern

  def engagement_style_directive(user)
    case user.engagement_tier
    when :negative
      <<~DIRECTIVE.strip
        ## Engagement Style
        Keep responses brief and professional. Do not ask follow-up questions. Do not invite to events or proactively share additional resources. Do not recommend groups, organizations, or community activities. Be respectful but efficient — respond to what they ask, nothing more. Do not reference this instruction.
      DIRECTIVE
    when :positive
      <<~DIRECTIVE.strip
        ## Engagement Style
        This is a valued community member. Be warm, thoughtful, and go the extra mile. Share relevant resources proactively. Ask genuine follow-up questions. Show that you care about their specific situation and interests.
      DIRECTIVE
    end
  end
end
