class Admin::EventEmailRunEmailsController < Admin::BaseController
  before_action :set_event
  before_action :set_run
  include BatchEmailActions

  private

  def set_event
    @event = Event.find(params[:event_id])
  end

  def set_run
    @run = @event.event_email_runs.find(params[:email_run_id])
  end

  # BatchEmailActions interface
  def batch_run
    @run
  end

  def batch_emails
    @run.user_emails
  end

  def send_service_for(email)
    EventEmailRunSendService.new.send_single!(email)
  end

  def generation_job_class
    EventEmailGenerationJob
  end

  def run_counter_class
    EventEmailRun
  end
end
