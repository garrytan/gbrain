class EventEmailRunSendService
  include BatchRunSendable

  def send_single!(user_email)
    log "[EventEmailRunSendService].send_single! - email ##{user_email.id}"

    EventEmailMailJob.perform_later(user_email.id)
  end

  private

  def service_name = "EventEmailRunSendService"
  def approved_emails(run) = run.user_emails.where(status: "approved")
  def mailer_method = ->(email) { EventMailer.ai_event_email(email) }

  def on_sent(email)
    EventEmailRun.increment_counter(:sent_count, email.event_email_run_id)
  end
end
