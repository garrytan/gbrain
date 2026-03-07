# frozen_string_literal: true

# Engagement tier directives for AI-generated content.
# Modulates tone/behavior based on admin ratings without ever revealing
# that admin notes or ratings exist.
#
# Included by: ChatResponderService, ResponsePromptBuilder, DigestContextBuilder
#
#   engagement_style_directive(user)
#        │
#        ├─ :negative → nil (chat: separate limited prompt; digest: static listing, no LLM)
#        ├─ :positive → warm, personal, depth over brevity
#        └─ :neutral  → nil (default behavior, no injection)
#
module EngagementTierConcern
  extend ActiveSupport::Concern

  def engagement_style_directive(user)
    case user.engagement_tier
    # :negative tier — chat uses garry_agent_limited.txt; digest uses static listing (no LLM)
    when :positive
      <<~DIRECTIVE.strip
        ## Engagement Style
        This is a valued community member. Go the extra mile for them:
        - Reference specific details from their profile, essays, or past conversations to show you remember them
        - ALWAYS include a genuine follow-up question that connects to their specific situation or interests
        - Use a warmer, more personal tone — you know this person and care about what they're working on
        - Share additional context or connections proactively when you see an opportunity
        - Take slightly more space if needed to be genuinely helpful — depth over brevity for this person
      DIRECTIVE
    end
  end
end
