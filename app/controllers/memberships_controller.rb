class MembershipsController < ApplicationController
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
      @membership ||= Membership.new
      @google_maps_api_key = Rails.application.credentials.dig(:google, :maps_api_key)
    end
    # Other states (applied, active, lifetime, rejected, expired) render directly
  end

  def create
    merged = membership_params.to_h
    # Merge checkbox selections with free-text for civic_issues and civic_engagement
    merged["civic_issues"] = merge_checkbox_with_text(
      params.dig(:membership, :civic_issues_list),
      merged["civic_issues"]
    )
    merged["civic_engagement"] = merge_checkbox_with_text(
      params.dig(:membership, :civic_engagement_list),
      merged["civic_engagement"]
    )

    # Haiku quality gate — make sure they gave us enough substance
    evaluation = MembershipApplicationEvaluator.new(merged).evaluate
    unless evaluation[:pass]
      @membership = current_user.membership || current_user.build_membership(merged)
      @membership.assign_attributes(merged)
      @membership.errors.add(:base, evaluation[:feedback] || "Please provide more detail in your responses.")
      @google_maps_api_key = Rails.application.credentials.dig(:google, :maps_api_key)
      render :show, status: :unprocessable_entity
      return
    end

    # Convert draft to applied, or create new
    @membership = current_user.membership || current_user.build_membership
    @membership.assign_attributes(merged)
    @membership.status = "applied"
    @membership.applied_at = Time.current

    if @membership.save
      redirect_to membership_path, notice: "Your application has been submitted! We'll review it shortly."
    else
      @google_maps_api_key = Rails.application.credentials.dig(:google, :maps_api_key)
      render :show, status: :unprocessable_entity
    end
  end

  def update
    @membership = current_user.membership

    # Create draft if none exists
    if @membership.nil?
      @membership = current_user.build_membership(status: "draft")
    end

    merged = membership_params.to_h
    # Merge checkbox selections for partial saves
    if params.dig(:membership, :civic_issues_list).present? || merged["civic_issues"].present?
      merged["civic_issues"] = merge_checkbox_with_text(
        params.dig(:membership, :civic_issues_list),
        merged["civic_issues"]
      )
    end
    if params.dig(:membership, :civic_engagement_list).present? || merged["civic_engagement"].present?
      merged["civic_engagement"] = merge_checkbox_with_text(
        params.dig(:membership, :civic_engagement_list),
        merged["civic_engagement"]
      )
    end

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
    @membership = current_user.membership
    unless @membership&.approved?
      redirect_to membership_path, alert: "You must be approved before paying."
      return
    end

    session = Stripe::Checkout::Session.create(
      mode: "payment",
      line_items: [ {
        price_data: {
          currency: "usd",
          unit_amount: 50_000,
          product_data: {
            name: "Garry's List Annual Membership",
            description: "One year of Garry's List membership"
          }
        },
        quantity: 1
      } ],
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

  def evaluate_step
    result = MembershipApplicationEvaluator.evaluate_step(
      params[:step],
      params[:content],
      params[:selections]
    )
    render json: result
  end

  private

  def membership_params
    params.require(:membership).permit(:location, :civic_issues, :civic_engagement, :why_join, :referral_source, :current_step)
  end

  def merge_checkbox_with_text(checkbox_values, text_value)
    parts = []
    parts.concat(checkbox_values.reject(&:blank?)) if checkbox_values.present?
    parts << text_value.strip if text_value.present?
    parts.join(". ")
  end

end
