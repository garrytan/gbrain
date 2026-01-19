class Admin::DonationReceiptsController < Admin::BaseController
  def index
    receipts = DonationReceipt.includes(:user).order(created_at: :desc)

    if params[:status].present?
      receipts = receipts.where(status: params[:status])
    else
      receipts = receipts.pending
    end

    @page = (params[:page] || 1).to_i
    @per_page = 20
    @total_count = receipts.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @donation_receipts = receipts.offset((@page - 1) * @per_page).limit(@per_page)
  end

  def show
    @donation_receipt = DonationReceipt.find(params[:id])
  end

  def approve
    @donation_receipt = DonationReceipt.find(params[:id])
    @donation_receipt.approve!
    redirect_to admin_donation_receipts_path, notice: "Receipt approved successfully."
  end

  def reject
    @donation_receipt = DonationReceipt.find(params[:id])
    @donation_receipt.reject!
    redirect_to admin_donation_receipts_path, notice: "Receipt rejected."
  end
end
