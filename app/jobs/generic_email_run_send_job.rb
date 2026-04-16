class GenericEmailRunSendJob < ApplicationJob
  self.priority = Priority::User::Async

  def perform(run_id)
    run = GenericEmailRun.find_by(id: run_id)
    return unless run
    return unless run.status.in?(%w[ready_for_review sending])

    GenericEmailRunSendService.new.send_approved!(run)
  end
end
