class GenericEmailMailer < ApplicationMailer
  # Raised when the writer service produced a UserEmail with no subject and
  # no run.static_subject fallback. Should be impossible — both the writer
  # service and EmailRunGenerationService pre-flight this. Specific class
  # makes the failure obvious in logs/Sentry instead of a bare RuntimeError.
  class MissingSubjectError < StandardError; end

  layout "mailer_blocks", only: [:ai_generic_email]

  helper UserEmailHelper
  include UserEmailHelper

  default from: -> { from_address(:events, display_name: "Garry Tan", local_part: "garry") }

  # Audience-filtered email. The mailer's only job is to render — no block
  # mutation, no dynamic CTA injection. Blocks live on user_email after
  # approval (EmailRunApprovalService snapshots them). Pre-snapshot rows
  # (legacy / unapproved) fall back to run.blocks.
  #
  # Greeting + unsubscribe are system blocks. EmailBlockRenderer auto-inserts
  # them when they aren't present in the input, so legacy blocks still
  # render correctly during the transition.
  def ai_generic_email(user_email, body_override: nil)
    @user_email = user_email
    @user = user_email.user
    @run = user_email.generic_email_run
    @body = body_override || user_email.body.to_s
    @unsubscribe_token = generate_unsubscribe_token_for(@user_email)
    @unsubscribe_url = @unsubscribe_token.present? ? email_unsubscribe_url(token: @unsubscribe_token) : nil

    raw_blocks = user_email.blocks.presence || @run.blocks
    # Resolve any per-recipient dynamic_url CTAs (e.g. RSVP) right before
    # rendering — tokens stay fresh even for long-queued batches.
    @blocks = DynamicUrlResolver.new(user_email).resolve(raw_blocks)

    # Subject precedence: admin-edited final_subject → AI-generated subject →
    # admin-authored static_subject. NEVER fall back to @run.name — that's the
    # admin-only label. If everything is blank, raise rather than send a
    # subject-less email; the writer service is supposed to guarantee one.
    subject = user_email.subject.presence || @run.static_subject.presence
    raise MissingSubjectError, "no subject for user_email=#{user_email.id}" if subject.blank?

    mail(
      to: @user.email_address,
      reply_to: user_email.reply_to_address,
      subject: subject
    )
  end
end
