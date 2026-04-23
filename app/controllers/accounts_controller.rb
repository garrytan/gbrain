class AccountsController < ApplicationController
  before_action :require_authentication
  before_action :set_user_and_linked_emails

  def show
  end

  def update
    # Geocode address if provided/changed
    new_address = params[:user][:address]&.strip
    current_address = [@user.address_1, @user.city, @user.state].compact_blank.join(", ")

    if new_address.present? && new_address != current_address
      result = AddressGeocodeService.geocode(new_address)
      if result
        @user.update_from_geocode_result(result)
      else
        @user.errors.add(:address, "could not be found. Try a full street address with city and state.")
        return render :show, status: :unprocessable_entity
      end
    end

    if @user.update(account_params)
      if params[:name_flagged] == "1" && @user.saved_change_to_name?
        @user.update_columns(name_flagged: true, name_flag_reason: "confirmed_by_user", name_flagged_at: Time.current)
      end
      # "All others" toggle on the UI binds to marketing_notifications but
      # also gates comment reply alerts — mirror the value and destroy
      # existing comment subscriptions when turning it off.
      if @user.saved_change_to_marketing_notifications?
        @user.update!(comment_notifications: @user.marketing_notifications)
        @user.comment_subscriptions.destroy_all unless @user.marketing_notifications
      end
      redirect_to account_path, notice: "Settings saved."
    else
      render :show, status: :unprocessable_entity
    end
  end

  def set_password
    redirect_to account_path unless @user.force_password_reset?
  end

  def update_password
    from_set_password = @user.force_password_reset?

    # If user already has a password (and isn't forced to reset), require current password
    if @user.password_digest.present? && !@user.force_password_reset?
      unless @user.authenticate(params[:current_password])
        @user.errors.add(:current_password, "is incorrect")
        render :show, status: :unprocessable_entity
        return
      end
    end

    if @user.update(password_params)
      @user.update!(force_password_reset: false) if @user.force_password_reset?
      # Clear discovered flags — user is now a real member
      if @user.discovered?
        @user.update!(
          discovered_via: nil, discovered_at: nil,
          email_frequency: @user.email_frequency == "off" ? User::DEFAULT_EMAIL_FREQUENCY : @user.email_frequency
        )
      end
      if from_set_password
        redirect_to root_path, notice: "Password set. Welcome to Garry's List!"
      else
        redirect_to account_path, notice: @user.password_digest_previously_was.nil? ? "Password set." : "Password updated."
      end
    else
      if from_set_password
        render :set_password, status: :unprocessable_entity
      else
        render :show, status: :unprocessable_entity
      end
    end
  end

  private

  def set_user_and_linked_emails
    @user = current_user
    @linked_emails = @user.linked_emails.order(verified_at: :desc, created_at: :desc)
  end

  def account_params
    params.require(:user).permit(
      :name, :avatar, :x_handle, :threads_handle, :instagram_handle,
      :public_profile, :email_frequency,
      :event_notifications, :marketing_notifications, :comment_notifications
    )
  end

  def password_params
    params.require(:user).permit(:password, :password_confirmation)
  end
end
