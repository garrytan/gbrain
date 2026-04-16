class GenericEmailRunSendService
  include BatchRunSendable

  def send_single!(user_email)
    log "[GenericEmailRunSendService].send_single! - email ##{user_email.id}"

    GenericEmailMailJob.perform_later(user_email.id)
  end

  private

  def service_name = "GenericEmailRunSendService"
  def approved_emails(run) = run.user_emails.where(status: "approved")
  def mailer_method = ->(email) { GenericEmailMailer.ai_generic_email(email) }

  def on_sent(email)
    GenericEmailRun.increment_counter(:sent_count, email.generic_email_run_id)
  end
end
