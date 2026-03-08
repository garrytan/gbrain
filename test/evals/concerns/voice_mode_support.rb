# frozen_string_literal: true

# Shared concern for A/B testing voice resolution paths in eval runners.
# Include in any eval runner to enable VOICE_MODE=control|treatment.
#
#   ┌──────────────────────────────────────────────────────┐
#   │  VOICE_MODE env var                                   │
#   │                                                       │
#   │  "control"   → DISABLE_WRITING_VOICES=1               │
#   │                → GarryVoiceConcern hardcoded           │
#   │                                                       │
#   │  "treatment" → normal WritingVoice resolution          │
#   │  (default)     → fallback chain if fields empty        │
#   └──────────────────────────────────────────────────────┘
#
# Usage:
#   VOICE_MODE=control bin/test-lane --eval test/evals/post_generation_eval_test.rb
#   bin/rails "eval:compare[branch_control,branch]"
module VoiceModeSupport
  extend ActiveSupport::Concern

  class_methods do
    def voice_mode
      ENV.fetch("VOICE_MODE", "treatment")
    end
  end

  # Call at the start of each runner's `run` method, before prompt building.
  # Idempotent — safe to call multiple times per worker.
  def apply_voice_mode!
    if self.class.voice_mode == "control"
      ENV["DISABLE_WRITING_VOICES"] = "1"
    else
      ENV.delete("DISABLE_WRITING_VOICES")
    end
  end
end
