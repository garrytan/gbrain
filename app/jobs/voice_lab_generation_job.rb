# frozen_string_literal: true

# Quick Sample generation for the Voice Lab.
# Runs VoiceLabService to generate content through real prompt builders
# with a forced WritingVoice.
class VoiceLabGenerationJob < ApplicationJob
  self.priority = Priority::Admin::Async

  limits_concurrency to: 1, key: ->(run_id) { "voice_lab_#{run_id}" }
  def perform(run_id)
    run = VoiceLabRun.find(run_id)
    return unless run.status == "pending"

    VoiceLabService.new(run).generate!
    Rails.logger.info "[VoiceLabGenerationJob] Completed VoiceLabRun##{run_id} (#{run.channel})"

    # Chain auto-eval (PG + Berkeley persona judges) for quality signal
    VoiceLabAutoEvalJob.perform_later(run_id)
  rescue StandardError => e
    run&.update!(status: "failed", error_message: "#{e.class}: #{e.message}".truncate(2000), completed_at: Time.current) rescue nil
    raise
  end

  def proctitle_description
    "VoiceLabGenerationJob(VoiceLabRun##{arguments.first})"
  end
end
