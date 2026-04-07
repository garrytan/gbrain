# Posts an X thread to Twitter/X via the posting service.
# Queue: high (time-sensitive scheduled posting)
#
class XThreadPostJob < ApplicationJob
  self.priority = Priority::Admin::Waiting

  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def perform(x_thread_id)
    x_thread = XThread.find(x_thread_id)

    Rails.logger.info "[XThreadPostJob] Starting post for XThread##{x_thread_id}"

    service = XThreadPostingService.new(x_thread)
    service.post!

    Rails.logger.info "[XThreadPostJob] Complete for XThread##{x_thread_id} (status=#{x_thread.reload.status})"
  end
end
