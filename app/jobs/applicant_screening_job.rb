class ApplicantScreeningJob < ApplicationJob
  include ProcessingRunnable

  self.priority = Priority::Pipeline

  retry_on ApplicantScreeningService::Error, wait: :polynomially_longer, attempts: 3
  retry_on CrustDataService::RateLimitError, wait: 1.minute, attempts: 5
  retry_on XApiService::RateLimitError, wait: 1.minute, attempts: 5

  def perform(user_id)
    user = User.find(user_id)
    start_processing_run!(target: user, job_type: "ApplicantScreeningJob")

    ApplicantScreeningService.new(user, processing_run: @processing_run).run

    complete_processing_run!(final_step: "completed")
  rescue => e
    fail_processing_run!(error: e, final_step: "failed")
    raise
  end
end
