class EmailSubscribersController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login

  def create
    @email_subscriber = EmailSubscriber.new(
      email: params[:email],
      source_url: params[:source_url]
    )

    # Extract UTM params from source URL
    if params[:source_url].present?
      @email_subscriber.utm_params = EmailSubscriber.extract_utm_params(params[:source_url])
    end

    respond_to do |format|
      if @email_subscriber.save
        format.turbo_stream
        format.html { redirect_to root_path, notice: "Thanks for subscribing!" }
      else
        format.turbo_stream { render :create_error, status: :unprocessable_entity }
        format.html { redirect_to root_path, alert: @email_subscriber.errors.full_messages.first }
      end
    end
  end
end
