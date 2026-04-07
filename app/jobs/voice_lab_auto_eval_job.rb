# frozen_string_literal: true

# Background job that runs auto-eval (PG + Berkeley persona judges) on
# completed Quick Sample VoiceLabRuns. Chained from VoiceLabGenerationJob.
class VoiceLabAutoEvalJob < ApplicationJob
  self.priority = Priority::Admin::Async

  def perform(run_id)
    run = VoiceLabRun.find(run_id)
    VoiceLabAutoEvaluator.new(run).evaluate
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[VoiceLabAutoEvalJob] Run #{run_id} not found, skipping"
  rescue StandardError => e
    Rails.logger.error "[VoiceLabAutoEvalJob] Failed for run #{run_id}: #{e.class}: #{e.message}"
    # The evaluator already writes failed status to scores, so just log
  end
end
