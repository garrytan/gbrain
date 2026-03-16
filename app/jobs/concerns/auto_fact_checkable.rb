# Auto-enqueues a FactCheckJob after regeneration completes.
#
# Included by PostRegenerationJob and PostReingestJob so every
# regeneration path (direct, reingest, LFG→MEGA Part B) gets
# an automatic fact-check without duplicating the enqueue logic.
#
# Non-fatal: if the enqueue fails, the post keeps "generated"
# status and the admin can trigger a manual fact-check.
#
# Expects @post to be set by the including job.
#
module AutoFactCheckable
  extend ActiveSupport::Concern

  private

  def enqueue_auto_fact_check!
    unless @post.structured_content&.dig("body").present?
      AdminMailer.post_draft_ready(@post).deliver_later
      return
    end

    @post.update!(
      generation_status: "fact_checking",
      async_job_type: "fact_checking",
      async_job_started_at: Time.current
    )
    FactCheckJob.perform_later(@post.id, previous_status: "generated", notify: true)
  rescue => e
    Rails.logger.error("[#{self.class.name}] Auto fact-check enqueue failed for Post##{@post&.id}: #{e.class}: #{e.message}")
    unless @post&.update(generation_status: "generated", async_job_type: nil, async_job_started_at: nil)
      Rails.logger.error("[#{self.class.name}] Auto fact-check rollback also failed for Post##{@post&.id} — post may be stuck in fact_checking")
    end
    AdminMailer.post_draft_ready(@post).deliver_later
  end
end
