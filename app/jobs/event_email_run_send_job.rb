class EventEmailRunSendJob < ApplicationJob
  self.priority = Priority::User::Async

  def perform(run_id)
    run = EventEmailRun.find_by(id: run_id)
    return unless run
    return unless run.status.in?(%w[ready_for_review sending])

    EventEmailRunSendService.new.send_approved!(run)
  end
end
