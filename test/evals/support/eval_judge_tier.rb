# frozen_string_literal: true

# EvalJudgeTier — thin wrapper around AnthropicAdapter::TIERS for eval judge model selection.
#
# Reads EVAL_JUDGE_TIER env var and maps to model IDs:
#
#   EVAL_JUDGE_TIER=fast      → Haiku structural + Haiku persona
#   EVAL_JUDGE_TIER=standard  → Sonnet structural + Sonnet persona  (DEFAULT)
#   EVAL_JUDGE_TIER=full      → Sonnet structural + Opus persona
#
# Used as method defaults in judge initialize (evaluated at call time, not load time):
#   def initialize(model: EvalJudgeTier.structural_model)
#
module EvalJudgeTier
  TIER_ALIASES = { "haiku" => "fast", "sonnet" => "standard", "opus" => "full" }.freeze
  DEFAULT = "standard"

  module_function

  def current_tier
    raw = ENV.fetch("EVAL_JUDGE_TIER", DEFAULT).downcase
    TIER_ALIASES.fetch(raw, raw).tap do |tier|
      unless AnthropicAdapter::TIERS.key?(tier)
        raise "Invalid EVAL_JUDGE_TIER='#{raw}'. Valid: fast, standard, full (aliases: haiku, sonnet, opus)"
      end
    end
  end

  # At "full" tier: structural stays Sonnet (same as current behavior).
  # At other tiers: uses the tier's model.
  def structural_model
    current_tier == "full" ? AnthropicAdapter::MODEL_SONNET : AnthropicAdapter.model_for_tier(current_tier)
  end

  # Persona model always matches tier: fast→Haiku, standard→Sonnet, full→Opus
  def persona_model
    AnthropicAdapter.model_for_tier(current_tier)
  end

  def tier_label
    current_tier
  end
end
