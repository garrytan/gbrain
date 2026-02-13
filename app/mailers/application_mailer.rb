class ApplicationMailer < ActionMailer::Base
  default from: "Garry's List <noreply@garryslist.org>"
  layout "mailer"

  # Ensure all mailer URLs use https — hardened against test parallelism
  # polluting default_url_options from environment config.
  def default_url_options
    super.merge(protocol: "https")
  end

  after_action :tag_for_resend

  private

  def tag_for_resend
    # Resend tags only allow ASCII letters, numbers, underscores, and dashes
    headers["tags"] = [{ name: "mailer", value: "#{self.class.name}_#{action_name}" }]
  end
end
