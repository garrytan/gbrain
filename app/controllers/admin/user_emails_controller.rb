class Admin::UserEmailsController < Admin::BaseController
  before_action :set_digest_run
  include BatchEmailActions
  before_action :set_digest_email_for_reply, only: [:simulate_reply]

  # POST /admin/digests/:digest_id/emails/:id/simulate_reply.json
  # Dev-only: simulate a user replying to this digest email
  def simulate_reply
    unless Rails.env.local?
      render json: { error: "Only available in development" }, status: :forbidden
      return
    end

    body = params[:body].presence || "Thanks Garry, this is a simulated reply for testing."
    user = @digest_email.user

    reply = UserReply.create!(
      user_email: @digest_email,
      user: user,
      raw_body: body,
      extracted_body: body,
      from_email: user.email_address,
      subject: "Re: #{@digest_email.subject}",
      message_id: "<sim-#{SecureRandom.hex(8)}@dev.garryslist.org>",
      in_reply_to: "<digest-#{@digest_email.id}@#{AppConstants.reply_domain}>",
      processing_status: "pending",
      received_at: Time.current
    )

    ProcessUserReplyJob.perform_later(reply.id)

    render json: { id: reply.id, digest_email_id: @digest_email.id, status: "created" }
  end

  private

  def set_digest_run
    @digest_run = DigestRun.find(params[:digest_id])
  end

  def set_digest_email_for_reply
    @digest_email = @digest_run.digest_emails.find(params[:id])
  end

  # BatchEmailActions interface
  def batch_run
    @digest_run
  end

  def batch_emails
    @digest_run.digest_emails
  end

  def send_service_for(email)
    DigestSendService.new.send_single!(email)
  end

  def generation_job_class
    UserEmailGenerationJob
  end

  def run_counter_class
    DigestRun
  end
end
