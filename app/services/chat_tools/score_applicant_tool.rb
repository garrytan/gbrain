module ChatTools
  # Terminal tool for applicant affinity scoring. When the LLM calls this,
  # the tool-calling loop captures the scoring fields, and the result
  # is used to create the screening record.
  #
  # This tool is NOT used in chat — only in ApplicantAffinityScorer.
  class ScoreApplicantTool < BaseTool
    def self.name
      "score_applicant"
    end

    def self.description
      "Submit your final applicant score. Call this AFTER you've finished researching with other tools."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          affinity_score: {
            type: "integer",
            description: "Score from -100 (strongly misaligned) to 100 (strongly aligned)"
          },
          reasoning: {
            type: "string",
            description: "2-3 sentence explanation of the score with specific evidence"
          },
          flags: {
            type: "array",
            items: {
              type: "object",
              properties: {
                category: { type: "string", description: "Flag category (e.g., union_ties, dsa_socialist, far_right_extremism, sf_progressive_machine, single_issue_obsession, bot_parody, pro_housing, founder_builder, cancel_culture, violent_speech, pro_tech, progressive_omnicause, pro_israel, civic_action)" },
                severity: { type: "string", enum: %w[positive low medium high] },
                detail: { type: "string", description: "Specific evidence for this flag" }
              },
              required: %w[category severity detail]
            },
            description: "Array of flags found in the applicant's profile"
          },
          recommendation: {
            type: "string",
            enum: %w[approve flag_for_review decline],
            description: "approve (score 30+), flag_for_review (0-29), decline (< 0)"
          },
          admin_summary: {
            type: "string",
            description: "200-character max summary for admin quick-glance. Format: 'Role/identity, key stance, key interest. Location detail.'"
          }
        },
        required: %w[affinity_score reasoning flags recommendation admin_summary]
      }
    end

    def call(input)
      # The tool itself is a no-op — ApplicantAffinityScorer extracts
      # the input from the tool_call_log after the loop.
      "Score submitted."
    end
  end
end
