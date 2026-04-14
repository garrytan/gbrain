class EventRsvpsController < ApplicationController
  include CivicRoleSaveable

  allow_unauthenticated_access
  skip_before_action :require_invite_or_login

  layout "minimal"

  # GET /rsvp/:token — landing page with event details + Yes/No buttons
  def show
    payload = EventInvitation.verify_rsvp_token(params[:token])
    unless payload
      @error = :expired
      return render :show, status: :unprocessable_entity
    end

    @user = User.find_by(id: payload[:user_id])
    @event = Event.find_by(id: payload[:event_id])
    unless @user && @event
      @error = :not_found
      return render :show, status: :not_found
    end

    if @user.blocked?
      @error = :blocked
      return render :show, status: :forbidden
    end

    @invitation = EventInvitation.find_by(event: @event, user: @user)
    @token = params[:token]
  end

  # POST /rsvp/:token — process RSVP (confirm or decline)
  def update
    payload = EventInvitation.verify_rsvp_token(params[:token])
    unless payload
      @error = :expired
      return render :show, status: :unprocessable_entity
    end

    @user = User.find_by(id: payload[:user_id])
    @event = Event.find_by(id: payload[:event_id])
    unless @user && @event
      @error = :not_found
      return render :show, status: :not_found
    end

    if @user.blocked?
      @error = :blocked
      return render :show, status: :forbidden
    end

    @invitation = EventInvitation.find_by(event: @event, user: @user)
    unless @invitation
      @error = :not_found
      return render :show, status: :not_found
    end

    @token = params[:token]

    # Save date_of_birth on first RSVP (skip on change-mind flows)
    if @user.date_of_birth.blank? && params[:date_of_birth].present?
      @user.update!(date_of_birth: Date.parse(params[:date_of_birth]))
    end

    # Save elected official self-identification
    save_civic_roles(@user, params)

    case params[:response]
    when "confirm"
      # Ticketed events may only be confirmed by the ActBlue webhook after
      # real payment lands. The RSVP page hides the confirm button for
      # ticketed events, but this endpoint is directly reachable — anyone
      # with the token URL could otherwise POST response=confirm and get
      # a free confirmed invitation.
      if @event.ticketed? && @invitation.payment_status != "paid"
        @error = :payment_required
        return render :show, status: :unprocessable_entity
      end

      if @event.at_capacity? && @invitation.status != "confirmed"
        @error = :at_capacity
        return render :show, status: :unprocessable_entity
      end
      @invitation.confirm!
      EventMailer.confirmation(@invitation).deliver_later
    when "decline"
      @invitation.decline!
    else
      @error = :not_found
      return render :show, status: :unprocessable_entity
    end

    # Create session as side benefit (if not already logged in)
    start_new_session_for(@user) unless authenticated?

    @confirmed = params[:response] == "confirm"
    render :show
  end
end
