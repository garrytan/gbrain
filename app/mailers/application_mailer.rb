class ApplicationMailer < ActionMailer::Base
  default from: "Garry's List <noreply@garryslist.org>"
  layout "mailer"

  after_action :tag_for_resend

  private

  def tag_for_resend
    # Resend tags only allow ASCII letters, numbers, underscores, and dashes
    headers["tags"] = [{ name: "mailer", value: "#{self.class.name}_#{action_name}" }]
  end
end
