class MembershipsController < ApplicationController
  before_action :load_google_maps_key, only: [:show, :create]

  def show
    @membership = current_user.membership

    # Flash messages from Stripe redirect
    if params[:payment] == "success"
      # Reload membership in case webhook already fired
      @membership&.reload
      if @membership&.active?
        flash.now[:notice] = "Payment received! Welcome to Garry's List."
      else
        flash.now[:notice] = "Payment received! Your membership will be activated shortly."
      end
    elsif params[:payment] == "cancelled"
      flash.now[:alert] = "Payment was cancelled. You can try again when you're ready."
    end

    if @membership.nil? || @membership.draft?
      # Show application form (new or resume draft)
      @membership ||= Membership.new(membership_version: Membership.current_version)
    end

    # Load conversation thread for conversational onboarding confirmation page
    if @membership&.applied? && @membership.outreach_conversation_id.present?
      @outreach_thread = @membership.conversation_thread
    end
    # Other states (applied, active, lifetime, rejected, expired) render directly
  end

  def create
    # Handle TOS acceptance for users who haven't accepted yet (e.g. article flow)
    if current_user.accepted_tos_at.blank?
      if params[:accept_tos] == "1"
        current_user.update!(accepted_tos_at: Time.current)
      else
        @membership = current_user.membership || current_user.build_membership(membership_version: Membership.current_version)
        @membership.errors.add(:base, "You must accept the Terms of Service to continue.")
        render :show, status: :unprocessable_entity
        return
      end
    end

    # Conversational onboarding: lightweight signup (social connect only, no essays)
    if params[:conversational_onboarding] == "1" && FeatureFlag.enabled?(:conversational_onboarding)
      return create_conversational
    end

    # Save elected official status to user (user-level, not membership)
    save_elected_official(current_user, params)

    merged = merge_civic_params(membership_params.to_h)

    # Haiku evaluation — store results for admin review but never block submission.
    # Per-step inline gate already nudges quality; humans make the final call.
    evaluation = MembershipApplicationEvaluator.new(merged).evaluate

    # Convert draft to applied, or create new
    @membership = current_user.membership || current_user.build_membership(membership_version: Membership.current_version)
    @membership.assign_attributes(merged)
    @membership.status = "applied"
    @membership.applied_at = Time.current
    @membership.evaluation_data = {
      passed: evaluation[:pass],
      affinity_signals: evaluation[:affinity_signals],
      evaluated_at: Time.current.iso8601
    }

    if @membership.save
      # Geocode location into districts for personalized ballot
      if @membership.location.present? && current_user.districts.blank?
        geo_result = AddressGeocodeService.geocode(@membership.location)
        current_user.update_from_geocode_result(geo_result) if geo_result
      end

      ApplicantScreeningJob.perform_later(current_user.id)
      redirect_to membership_path, notice: "Your application has been submitted! We'll review it shortly."
    else
      # Reset status so the view shows the form (not "Under Review") with errors
      @membership.status = @membership.status_was || "draft"
      render :show, status: :unprocessable_entity
    end
  end

  def update
    @membership = current_user.membership

    # Create draft if none exists
    if @membership.nil?
      @membership = current_user.build_membership(status: "draft", membership_version: Membership.current_version)
    end

    # Update user name if provided (step 0 collects name for users without one)
    if params.dig(:user, :name).present?
      current_user.update(name: params[:user][:name])
      if params[:name_flagged] == "1"
        current_user.update_columns(name_flagged: true, name_flag_reason: "confirmed_by_user", name_flagged_at: Time.current)
      end
    end

    # Persist TOS acceptance immediately on draft save (step 0)
    if params[:accept_tos] == "1" && current_user.accepted_tos_at.blank?
      current_user.update!(accepted_tos_at: Time.current)
    end

    # Save elected official status to user on draft save
    save_elected_official(current_user, params) if params.key?(:elected_official)

    merged = merge_civic_params(membership_params.to_h, conditional: true)

    # Update step if provided
    merged["current_step"] = params[:current_step].to_i if params[:current_step].present?

    @membership.assign_attributes(merged.compact_blank)

    if @membership.save
      render json: { success: true, step: @membership.current_step }
    else
      render json: { success: false, errors: @membership.errors.full_messages }, status: :unprocessable_entity
    end
  end

  def checkout
    unless FeatureFlag.enabled?(:require_payment)
      redirect_to membership_path, alert: "Payment is not available at this time."
      return
    end

    @membership = current_user.membership
    unless @membership&.approved?
      redirect_to membership_path, alert: "You must be approved before paying."
      return
    end

    # Idempotency: reuse recent pending payment session
    existing_payment = current_user.stripe_payments.where(status: "pending")
      .where("created_at > ?", 30.minutes.ago).last
    if existing_payment
      redirect_to membership_path, notice: "Your payment is being processed."
      return
    end

    session = Stripe::Checkout::Session.create(
      mode: "payment",
      line_items: [{
        price_data: {
          currency: "usd",
          unit_amount: 50_000,
          product_data: {
            name: "Garry's List Annual Membership",
            description: "One year of Garry's List membership"
          }
        },
        quantity: 1
      }],
      customer_email: current_user.email_address,
      success_url: membership_url(payment: "success"),
      cancel_url: membership_url(payment: "cancelled"),
      metadata: { user_id: current_user.id.to_s }
    )

    current_user.stripe_payments.create!(
      stripe_session_id: session.id,
      amount_cents: 50_000,
      status: "pending"
    )

    redirect_to session.url, allow_other_host: true
  end

  def edit_application
    @membership = current_user.membership
    unless @membership&.applied?
      redirect_to membership_path, alert: "Cannot edit — application is not in review."
      return
    end
    @membership.edit_application!
    redirect_to membership_path, notice: "You can now edit your application."
  end

  def evaluate_step
    result = MembershipApplicationEvaluator.evaluate_step(
      params[:step],
      params[:content],
      params[:selections],
      prior_exchanges: Array(params[:prior_exchanges]).map { |e| e.permit(:question, :content).to_h }
    )
    render json: result
  end

  private

  def load_google_maps_key
    @google_maps_api_key = Rails.application.credentials.dig(:google, :maps_api_key)
  end

  # Conversational onboarding: lightweight signup (social connect + optional address).
  # Screening runs on social profile data alone.
  def create_conversational
    # Update user name if provided
    if params.dig(:user, :name).present?
      current_user.update!(name: params[:user][:name])
    end

    # Save elected official status to user
    save_elected_official(current_user, params)

    location = params.dig(:membership, :location)
    civic_selections = Array(params.dig(:membership, :civic_issues_list)).reject(&:blank?)
    errors = []
    errors << [:location, "can't be blank"] if location.blank?
    errors << [:civic_issues_selected, "select at least one civic issue"] if civic_selections.empty?
    civic_text = params.dig(:membership, :civic_issues).to_s.strip
    errors << [:civic_issues, "must be at least 80 characters"] if civic_text.length < 80
    if errors.any?
      @membership = current_user.membership || current_user.build_membership(membership_version: Membership.current_version)
      errors.each { |field, msg| @membership.errors.add(field, msg) }
      render :show, status: :unprocessable_entity
      return
    end

    @membership = current_user.membership || current_user.build_membership
    @membership.status = "applied"
    @membership.applied_at = Time.current
    @membership.membership_version = Membership.current_version
    @membership.location = location
    @membership.civic_issues = params.dig(:membership, :civic_issues)
    @membership.civic_issues_selected = Array(params.dig(:membership, :civic_issues_list)).reject(&:blank?)

    if @membership.save
      # Geocode location into districts for personalized ballot
      if @membership.location.present? && current_user.districts.blank?
        geo_result = AddressGeocodeService.geocode(@membership.location)
        current_user.update_from_geocode_result(geo_result) if geo_result
      end

      ApplicantScreeningJob.perform_later(current_user.id)
      redirect_to membership_path, notice: "Application submitted! Garry will be in touch soon."
    else
      @membership.status = @membership.status_was || "draft"
      render :show, status: :unprocessable_entity
    end
  end

  # Save elected official self-identification to user.
  # Server-side guard: if checkbox checked but description blank, silently set to false.
  def save_elected_official(user, params)
    if params[:elected_official] == "1"
      desc = params[:elected_official_description].to_s.strip
      if desc.present?
        user.update!(elected_official: true, elected_official_description: desc)
      else
        user.update!(elected_official: false, elected_official_description: nil)
      end
    elsif params.key?(:elected_official)
      user.update!(elected_official: false, elected_official_description: nil)
    end
  end

  def membership_params
    params.require(:membership).permit(:location, :civic_issues, :civic_engagement, :why_join,
      :grew_up, :civic_anger_story, :most_broken, :influential_leader,
      :current_step, civic_issues_list: [], civic_engagement_list: [])
  end

  # Store checkbox selections in dedicated JSON array columns.
  # Text fields (civic_issues, civic_engagement) remain free text only.
  def merge_civic_params(merged, conditional: false)
    %w[civic_issues civic_engagement].each do |field|
      list_key = "#{field}_list"
      checkbox_values = merged.delete(list_key) || merged.delete(list_key.to_sym)

      next if conditional && !checkbox_values.present?

      merged["#{field}_selected"] = Array(checkbox_values).reject(&:blank?)
    end
    merged
  end
end
