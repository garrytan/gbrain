class MembershipsController < ApplicationController
  def show
    @membership = current_user.membership

    if @membership&.approved?
      # Show payment options (receipt upload or Stripe)
      load_receipt_data
    elsif @membership.nil?
      # Show application form
      @membership = Membership.new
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

    @membership = current_user.build_membership(merged)
    @membership.applied_at = Time.current

    if @membership.save
      redirect_to membership_path, notice: "Your application has been submitted! We'll review it shortly."
    else
      render :show, status: :unprocessable_entity
    end
  end

  def upload_receipt
    @membership = current_user.membership
    unless @membership&.approved?
      redirect_to membership_path, alert: "You must be approved before uploading receipts."
      return
    end

    @donation_receipt = current_user.donation_receipts.build(donation_receipt_params)
    if @donation_receipt.save
      redirect_to membership_path, notice: "Receipt uploaded successfully. Our team will review it shortly."
    else
      load_receipt_data
      render :show, status: :unprocessable_entity
    end
  end

  private

  def membership_params
    params.require(:membership).permit(:location, :civic_issues, :civic_engagement, :why_join, :referral_source)
  end

  def donation_receipt_params
    params.require(:donation_receipt).permit(:amount_cents, :donation_date, :organization_name, :receipt_file).tap do |p|
      if params[:donation_receipt][:amount_dollars].present?
        p[:amount_cents] = (params[:donation_receipt][:amount_dollars].to_f * 100).round
      end
    end
  end

  def merge_checkbox_with_text(checkbox_values, text_value)
    parts = []
    parts.concat(checkbox_values.reject(&:blank?)) if checkbox_values.present?
    parts << text_value.strip if text_value.present?
    parts.join(". ")
  end

  def load_receipt_data
    @donation_receipts = current_user.donation_receipts.order(created_at: :desc)
    @donation_receipt = DonationReceipt.new
    @total_approved = current_user.donation_receipts.approved.sum(:amount_cents)
    @amount_needed = [50_000 - @total_approved, 0].max
    @approved_organizations = Organization.active.where("gl_affinity_score >= 50").by_affinity
  end
end
