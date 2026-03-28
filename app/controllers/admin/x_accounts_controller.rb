class Admin::XAccountsController < Admin::BaseController
  before_action :set_x_account, only: %i[show edit update destroy sync]

  def index
    @x_accounts = XAccount.includes(:organization).order(:username)

    @stats = {
      total: XAccount.count,
      active: XAccount.active.count,
      garry: XAccount.garry.count
    }
  end

  def show
  end

  def new
    @x_account = XAccount.new(active: true)
  end

  def create
    @x_account = XAccount.new(x_account_params)

    # Try to lookup user info from X API
    lookup_user_info if @x_account.username.present?

    if @x_account.save
      redirect_to admin_x_account_path(@x_account), notice: "X account created."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit
  end

  def update
    if @x_account.update(x_account_params)
      redirect_to admin_x_account_path(@x_account), notice: "X account updated."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @x_account.destroy
    redirect_to admin_x_accounts_path, notice: "X account deleted."
  end

  def sync
    if params[:since_date].present?
      since = Date.parse(params[:since_date])
      until_date = params[:until_date].present? ? Date.parse(params[:until_date]) : Date.current
      XIngestionJob.perform_later(@x_account.id, since_date: since.to_s, until_date: until_date.to_s)
      redirect_to admin_x_account_path(@x_account), notice: "Backfill started for #{since.strftime('%b %d')} to #{until_date.strftime('%b %d')}."
    else
      XIngestionJob.perform_later(@x_account.id)
      redirect_to admin_x_account_path(@x_account), notice: "Sync started in background."
    end
  end

  def sync_all
    XSyncAllJob.perform_later
    redirect_to admin_x_accounts_path, notice: "Sync started for all active accounts."
  end

  private

  def set_x_account
    @x_account = XAccount.find(params[:id])
  end

  def x_account_params
    params.require(:x_account).permit(:username, :display_name, :organization_id, :is_garry, :active, :can_become_root_content_source)
  end

  def lookup_user_info
    return if @x_account.username.blank?

    service = XApiService.new
    user_data = service.lookup_user(@x_account.username)
    if user_data
      @x_account.user_id = user_data["id"]
      @x_account.display_name ||= user_data["name"]
    end
  rescue => e
    Rails.logger.warn "Could not lookup X user @#{@x_account.username}: #{e.message}"
  end
end
