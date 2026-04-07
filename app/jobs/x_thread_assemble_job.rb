# Assembles an X thread from pre-selected content atoms.
# Queue: high (user-triggered from admin UI)
#
class XThreadAssembleJob < ApplicationJob
  include AsyncStatusSafetyNet

  self.priority = Priority::Admin::Waiting

  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def safety_net_record = @x_thread
  def safety_net_max_attempts = 3

  def perform(x_thread_id, atoms:)
    @x_thread = XThread.find(x_thread_id)

    Rails.logger.info "[XThreadAssembleJob] Starting assembly for XThread##{x_thread_id} (#{atoms.length} atoms)"

    service = XThreadDesignerService.new(@x_thread)
    service.assemble!(atoms: atoms)

    Rails.logger.info "[XThreadAssembleJob] Complete for XThread##{x_thread_id} (status=#{@x_thread.reload.generation_status})"
  end
end
