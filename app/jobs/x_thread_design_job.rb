# Generates or regenerates an X thread via the agentic designer service.
# Queue: high (user-triggered from admin UI)
#
class XThreadDesignJob < ApplicationJob
  include AsyncStatusSafetyNet

  self.priority = Priority::Admin::Waiting

  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def safety_net_record = @x_thread
  def safety_net_max_attempts = 3

  def perform(x_thread_id, direction: nil)
    @x_thread = XThread.find(x_thread_id)

    Rails.logger.info "[XThreadDesignJob] Starting design for XThread##{x_thread_id}"

    service = XThreadDesignerService.new(@x_thread, direction: direction)
    service.design!

    Rails.logger.info "[XThreadDesignJob] Complete for XThread##{x_thread_id} (status=#{@x_thread.reload.generation_status})"
  end
end
