class UnsubscribesController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login
  skip_before_action :verify_authenticity_token, only: [:one_click]

  before_action :set_context_from_token, only: [:show, :update]

  CATEGORIES = %w[events digests all_others].freeze

  # GET /unsubscribe/:token
  # Human-facing preferences page — no login required.
  # MUST NOT mutate: email prefetchers (Gmail, Outlook, Defender, iMessage
  # previews, Slack unfurls) will fetch this URL to scan for phishing and
  # would silently unsubscribe real users if GET flipped state.
  def show
    unless @user
      render :invalid, layout: "application", status: :ok
      return
    end

    @just_unsubscribed = params[:unsubscribed].to_s.presence_in(CATEGORIES)
    render layout: "application"
  end

  # PATCH /unsubscribe/:token
  # Per-toggle form submission. Accepts category=events|digests|all_others
  # and value=on|off. The clicked email's resolved category is the default
  # when category param is missing (submitted by the primary "unsubscribe"
  # form on the landing page).
  def update
    unless @user
      render :invalid, layout: "application", status: :unprocessable_entity
      return
    end

    category = params[:category].to_s.presence_in(CATEGORIES) || @clicked_category
    unless category
      redirect_to(email_unsubscribe_path(token: params[:token])) and return
    end

    value = params[:value].to_s == "on" # checkbox checked = subscribed
    apply_category!(@user, category, subscribed: value)

    redirect_to email_unsubscribe_path(token: params[:token], unsubscribed: (value ? nil : category))
  end

  # POST /unsubscribe/one_click/:token
  # RFC 8058 machine endpoint — Gmail/Microsoft POST here directly.
  # No UI, no CSRF, no auth. Token in URL provides authentication.
  def one_click
    unless params["List-Unsubscribe"] == "One-Click"
      head :bad_request
      return
    end

    user, category = resolve_user_and_category(params[:token])
    unless user && category
      head :gone
      return
    end

    apply_category!(user, category, subscribed: false)
    head :ok
  end

  private

  def set_context_from_token
    @user, @clicked_category = resolve_user_and_category(params[:token])
  end

  # Verifies the token, resolves (user, category). Handles both the new
  # payload shape ({user_email_id, user_id}) and the legacy shape
  # ({user_id, email_type}) so links already in inboxes keep working.
  def resolve_user_and_category(token)
    data = verify_token(token)
    return [nil, nil] unless data

    user_email_id = data["user_email_id"] || data[:user_email_id]
    email_type    = data["email_type"]    || data[:email_type]
    user_id       = data["user_id"]       || data[:user_id]

    if user_email_id
      user_email = UserEmail.find_by(id: user_email_id)
      if user_email
        user = user_email.user || User.find_by(id: user_id)
        category = user_email.unsubscribe_category
        return [user, category_from_sym(category)]
      end
      # UserEmail was deleted — try falling back via user_id if present.
      user = User.find_by(id: user_id)
      return [user, nil] if user
      return [nil, nil]
    end

    # Legacy payload with {user_id, email_type}
    if user_id && email_type
      user = User.find_by(id: user_id)
      return [nil, nil] unless user
      return [user, legacy_email_type_to_category(email_type)]
    end

    [nil, nil]
  end

  def verify_token(token)
    Rails.application.message_verifier("email_unsubscribe").verify(token)
  rescue ActiveSupport::MessageVerifier::InvalidSignature
    nil
  end

  def category_from_sym(sym)
    case sym
    when :digests    then "digests"
    when :events     then "events"
    when :all_others then "all_others"
    end
  end

  def legacy_email_type_to_category(type)
    case type
    when "digest"          then "digests"
    when "event"           then "events"
    when "comment"         then "all_others"
    when "generic"         then "all_others" # best-effort: legacy generic tokens didn't encode event linkage
    end
  end

  # Apply a category preference to the user. :subscribed true flips flags
  # ON; false flips them OFF.
  def apply_category!(user, category, subscribed:)
    case category
    when "digests"
      if subscribed
        # Restore whatever cadence the user had before they turned digests
        # off. Falls back to DEFAULT_EMAIL_FREQUENCY for users who never
        # had a non-off value saved (pre-column rollout).
        restored = user.previous_email_frequency.presence || User::DEFAULT_EMAIL_FREQUENCY
        user.update!(email_frequency: restored)
      else
        # Save the current (non-off) cadence so we can restore it if they
        # re-subscribe later, instead of snapping everyone to "daily".
        prev = user.email_frequency == "off" ? user.previous_email_frequency : user.email_frequency
        user.update!(email_frequency: "off", previous_email_frequency: prev)
      end
    when "events"
      user.update!(event_notifications: subscribed)
    when "all_others"
      if subscribed
        user.update!(marketing_notifications: true, comment_notifications: true)
      else
        user.update!(marketing_notifications: false, comment_notifications: false)
        user.comment_subscriptions.destroy_all
      end
    end
  end
end
