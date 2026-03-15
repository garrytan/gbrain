class LinkedEmailsController < ApplicationController
  before_action :require_authentication, except: :verify
  allow_unauthenticated_access only: :verify
  rate_limit to: 3, within: 1.minute, only: :create, with: -> {
    redirect_to account_path, alert: "Too many requests. Try again later."
  }

  # POST /account/linked_emails — add a new email and send verification
  def create
    @linked_email = current_user.linked_emails.build(
      email: params[:email],
      source: "manual"
    )

    if @linked_email.save
      token = @linked_email.generate_token_for(:email_verification)
      LinkedEmailMailer.verification(@linked_email, token).deliver_later
      Rails.logger.info("[LinkedEmail] Created ##{@linked_email.id} for user ##{current_user.id} (email: #{@linked_email.email}, source: manual)")
      redirect_to account_path, notice: "Verification email sent to #{@linked_email.email}."
    else
      redirect_to account_path, alert: @linked_email.errors.full_messages.join(", ")
    end
  end

  # GET /auth/verify_email/:token — verify a linked email
  def verify
    linked_email = LinkedEmail.find_by_token_for(:email_verification, params[:token])

    unless linked_email
      redirect_to new_session_path, alert: "This verification link has expired or is invalid."
      return
    end

    if linked_email.verified?
      redirect_to account_path, notice: "This email is already verified."
      return
    end

    # If not logged in, store token in session and redirect to login
    unless authenticated?
      session[:pending_verify_email_token] = params[:token]
      redirect_to new_session_path,
        notice: "Please sign in to verify this email."
      return
    end

    # Verify the linked email belongs to the current user
    unless linked_email.user_id == current_user.id
      Rails.logger.warn("[LinkedEmail] Verification failed: user mismatch (expected ##{linked_email.user_id}, got ##{current_user.id})")
      redirect_to account_path, alert: "This verification link belongs to a different account."
      return
    end

    linked_email.verify!
    Rails.logger.info("[LinkedEmail] Verified ##{linked_email.id} for user ##{current_user.id}")
    redirect_to account_path, notice: "#{linked_email.email} has been verified and linked to your account."
  end

  # DELETE /account/linked_emails/:id — remove a linked email
  def destroy
    linked_email = current_user.linked_emails.find(params[:id])
    email = linked_email.email
    linked_email.destroy!
    Rails.logger.info("[LinkedEmail] Removed ##{linked_email.id} for user ##{current_user.id} (email: #{email})")
    redirect_to account_path, notice: "#{email} has been removed."
  rescue ActiveRecord::RecordNotFound
    redirect_to account_path, alert: "Email not found."
  end

  # PATCH /account/linked_emails/:id/make_primary — swap linked email with primary
  def make_primary
    linked_email = current_user.linked_emails.verified.find(params[:id])

    unless linked_email.verified?
      redirect_to account_path, alert: "Only verified emails can be made primary."
      return
    end

    old_email = current_user.email_address
    old_provider = current_user.provider
    old_uid = current_user.uid

    new_email = linked_email.email
    new_provider = linked_email.provider
    new_uid = linked_email.uid

    ActiveRecord::Base.transaction do
      # Delete the linked email to free the unique index on email
      linked_email.destroy!

      # Update user's primary identity
      current_user.update!(
        email_address: new_email,
        provider: new_provider,
        uid: new_uid
      )

      # Create linked email for the old primary
      current_user.linked_emails.create!(
        email: old_email,
        provider: old_provider,
        uid: old_uid,
        verified_at: Time.current,
        source: "primary_swap"
      )
    end

    Rails.logger.info("[LinkedEmail] Promoted to primary for user ##{current_user.id} (old: #{old_email} → new: #{new_email})")

    # Send security notification to the old email
    LinkedEmailMailer.primary_changed(current_user, old_email, new_email).deliver_later

    redirect_to account_path, notice: "Primary email changed to #{new_email}."
  rescue ActiveRecord::RecordNotFound
    redirect_to account_path, alert: "Email not found."
  rescue ActiveRecord::RecordInvalid => e
    Rails.logger.error("[LinkedEmail] Primary swap failed for user ##{current_user.id}: #{e.message}")
    redirect_to account_path, alert: "Could not change primary email. Please try again."
  end
end
