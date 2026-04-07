# Mines all content atoms from a post and assembles a thread from them.
# This is the "just generate" flow — no manual atom selection needed.
# Opus 4.6 + extended thinking picks the best atoms automatically.
#
# Queue: high (user-triggered from admin UI)
#
class XThreadAutoDesignJob < ApplicationJob
  include AsyncStatusSafetyNet

  self.priority = Priority::Admin::Waiting

  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def safety_net_record = @x_thread
  def safety_net_max_attempts = 3

  def perform(x_thread_id, direction: nil)
    @x_thread = XThread.find(x_thread_id)
    post = @x_thread.post

    Rails.logger.info "[XThreadAutoDesignJob] Starting for XThread##{x_thread_id} (Post##{post.id}: #{post.title.to_s.truncate(50)})"

    # Mine all atoms from the post's research data (mode-aware: auto skips quote_tweet atoms)
    posting_mode = @x_thread.posting_mode || "auto"
    cache_key = "post_atoms/#{post.id}/v2/#{posting_mode}"
    atoms = Rails.cache.fetch(cache_key, expires_in: 1.hour) do
      ContentAtomMinerService.new(post).mine!(posting_mode: posting_mode)
    end

    Rails.logger.info "[XThreadAutoDesignJob] Mined #{atoms.length} atoms, assembling thread"

    # Assemble thread from ALL atoms — Opus 4.6 + thinking picks the best ones
    service = XThreadDesignerService.new(@x_thread, direction: direction)
    service.assemble!(atoms: atoms)

    Rails.logger.info "[XThreadAutoDesignJob] Complete for XThread##{x_thread_id} (status=#{@x_thread.reload.generation_status})"
  end
end
