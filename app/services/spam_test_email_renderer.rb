# Renders a real recently-sent email through ActionMailer for use in spam tests.
#
# Instead of sending hardcoded HTML to MailReach seed addresses, this finds
# a real sent UserEmail and renders it through the production mailer pipeline
# (helpers, layouts, body_to_html, etc.) to get exact production HTML.
#
#   SpamTestEmailRenderer.render("digest", mailreach_code: "abc")
#   # => { html: "<html>...", subject: "California news..." }
#
class SpamTestEmailRenderer
  # Returns { html: String, subject: String }
  # Raises ActiveRecord::RecordNotFound if no recent sent email of that type exists.
  # Raises ArgumentError for unknown email types.
  def self.render(email_type, mailreach_code: nil)
    user_email = find_source_email(email_type)
    mail = render_mail(user_email)
    html = extract_html(mail)
    html = append_mailreach_code(html, mailreach_code)
    { html: html, subject: mail.subject }
  end

  class << self
    private

    def find_source_email(email_type)
      unless SpamTest::EMAIL_TYPES.include?(email_type)
        raise ArgumentError, "Unknown spam test email type: #{email_type}"
      end

      # Static GenericEmailRun sends have a blank generated_body by design —
      # their body lives on user_email.blocks (post-approval snapshot).
      # Filtering on generated_body would exclude those legitimate sends;
      # status = "sent" is the correctness signal.
      UserEmail.where(email_type: email_type, status: "sent")
               .order(created_at: :desc)
               .first! # raises ActiveRecord::RecordNotFound
    end

    def render_mail(user_email)
      case user_email.email_type
      when "digest"
        DigestMailer.digest(user_email)
      when "generic", "event_initial_invite", "event_follow_up", "event_you_should_meet", "event_save_the_date", "event_waitlist_invite"
        # Migrated event-typed user_emails carry their legacy email_type
        # string for audit but their parent run is a GenericEmailRun, so
        # the mailer path is unified.
        GenericEmailMailer.ai_generic_email(user_email)
      else
        raise ArgumentError, "No mailer configured for email type: #{user_email.email_type}"
      end
    end

    def extract_html(mail)
      mail.html_part&.body&.to_s || mail.body.to_s
    end

    def append_mailreach_code(html, code)
      return html if code.blank?
      escaped = ERB::Util.html_escape(code)
      html.sub("</body>", "<p style=\"font-size: 11px; color: #a0a0a0;\">#{escaped}</p></body>")
    end
  end
end
