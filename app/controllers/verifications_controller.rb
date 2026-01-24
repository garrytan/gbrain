class VerificationsController < ApplicationController
  def show
    @donation_receipts = current_user.donation_receipts.order(created_at: :desc)
    @donation_receipt = DonationReceipt.new
    @total_approved = current_user.donation_receipts.approved.sum(:amount_cents)
    @amount_needed = [50_000 - @total_approved, 0].max
    @approved_organizations = Organization.active.where("gl_affinity_score >= 50").by_affinity
  end

  def create
    @donation_receipt = current_user.donation_receipts.build(donation_receipt_params)

    if @donation_receipt.save
      current_user.update!(verification_status: "pending_review") if current_user.verification_status == "unverified"
      redirect_to verification_path, notice: "Receipt uploaded successfully. Our team will review it shortly."
    else
      @donation_receipts = current_user.donation_receipts.order(created_at: :desc)
      @total_approved = current_user.donation_receipts.approved.sum(:amount_cents)
      @amount_needed = [50_000 - @total_approved, 0].max
      render :show, status: :unprocessable_entity
    end
  end

  private

  def donation_receipt_params
    params.require(:donation_receipt).permit(:amount_cents, :donation_date, :organization_name, :receipt_file).tap do |p|
      if params[:donation_receipt][:amount_dollars].present?
        p[:amount_cents] = (params[:donation_receipt][:amount_dollars].to_f * 100).round
      end
    end
  end
end
