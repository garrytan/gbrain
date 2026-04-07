# frozen_string_literal: true

# Synthesizes a complete voice profile from analyzed writing samples.
# Enqueued after all samples have been analyzed.
#
# Uses Opus (~$0.50/call) so retry attempts are capped at 2.
class SynthesizeVoiceJob < ApplicationJob
  self.priority = Priority::Admin::Async

  limits_concurrency to: 1, key: ->(voice_id) { "synthesize_voice_#{voice_id}" }
  retry_on StandardError, wait: :polynomially_longer, attempts: 2

  def perform(voice_id)
    voice = WritingVoice.find(voice_id)

    VoiceExtractionService.new(voice).extract!
    Rails.logger.info "[SynthesizeVoiceJob] Voice profile synthesized for WritingVoice##{voice_id}"
  rescue StandardError => e
    Rails.logger.error "[SynthesizeVoiceJob] Extraction failed for WritingVoice##{voice_id}: #{e.class} #{e.message}"
    voice&.update!(status: "draft")
    raise
  end

  def proctitle_description
    "SynthesizeVoiceJob(WritingVoice##{arguments.first})"
  end
end
