class Admin::UserDeletionsController < Admin::BaseController
  def index
    @deletions = UserDeletion.includes(:deleted_by).order(created_at: :desc)
  end

  def new
    @user = User.find(params[:user_id])
    @service = UserAuditedDeletion.new(@user, deleted_by: current_user, reason: "user_request")
    @preview = @service.preview
    @rate_limited = UserDeletion.where("created_at > ?", UserAuditedDeletion::RATE_LIMIT_PERIOD.ago).exists?
  end

  def create
    @user = User.find(params[:user_id])
    reason = params[:reason].presence

    unless reason.present? && UserDeletion::REASONS.include?(reason)
      redirect_to new_admin_user_deletion_path(@user), alert: "Reason is required."
      return
    end

    UserAuditedDeletion.new(@user, deleted_by: current_user, reason: reason).destroy

    redirect_to admin_user_deletions_path, notice: "Account deleted successfully."
  rescue UserAuditedDeletion::RateLimitError => e
    redirect_to new_admin_user_deletion_path(@user), alert: e.message
  end
end
