class HomeChatController < ApplicationController
  allow_unauthenticated_access only: [:start]
  rate_limit to: 10, within: 3.minutes, only: [:start, :complete_signup], with: -> { render_rate_limited }

  def start
    email = params[:email]&.strip&.downcase
    zip_code = params[:zip_code]&.strip

    # Validate inputs
    unless email.present? && email.match?(URI::MailTo::EMAIL_REGEXP)
      respond_to do |format|
        format.turbo_stream { render_error("Please enter a valid email address.") }
        format.html { redirect_to root_path, alert: "Please enter a valid email address." }
      end
      return
    end

    unless zip_code.present? && zip_code.match?(/\A\d{5}(-\d{4})?\z/)
      respond_to do |format|
        format.turbo_stream { render_error("Please enter a valid ZIP code.") }
        format.html { redirect_to root_path, alert: "Please enter a valid ZIP code." }
      end
      return
    end

    # Find or create user by email
    user = User.find_or_initialize_by(email_address: email)
    if user.new_record?
      user.zip_code = zip_code
      unless user.save
        respond_to do |format|
          format.turbo_stream { render_error(user.errors.full_messages.first || "Something went wrong.") }
          format.html { redirect_to root_path, alert: user.errors.full_messages.first || "Something went wrong." }
        end
        return
      end
    elsif user.zip_code.blank?
      # Update zip code for existing users who don't have one
      user.update(zip_code: zip_code)
    end

    # Log them in
    start_new_session_for(user)

    # Create or find conversation
    @conversation = user.chat_conversations.first_or_create!

    respond_to do |format|
      format.turbo_stream
      format.html { redirect_to root_path }
    end
  end

  def complete_signup
    unless current_user
      redirect_to root_path, alert: "Please start a chat first."
      return
    end

    name = params[:name]&.strip
    password = params[:password]
    password_confirmation = params[:password_confirmation]

    if name.blank?
      render json: { error: "Please enter your name." }, status: :unprocessable_entity
      return
    end

    if password.blank? || password.length < 8
      render json: { error: "Password must be at least 8 characters." }, status: :unprocessable_entity
      return
    end

    if password != password_confirmation
      render json: { error: "Passwords don't match." }, status: :unprocessable_entity
      return
    end

    current_user.completing_signup!
    current_user.name = name
    current_user.password = password
    current_user.password_confirmation = password_confirmation

    if current_user.save
      # Redirect to their existing conversation to preserve context
      conversation = current_user.chat_conversations.first
      redirect_url = conversation ? chat_conversation_path(conversation) : chat_path
      render json: { success: true, redirect_url: redirect_url }
    else
      render json: { error: current_user.errors.full_messages.first || "Something went wrong." }, status: :unprocessable_entity
    end
  end

  private

  def render_error(message)
    render turbo_stream: turbo_stream.update("home-chat-error", partial: "home_chat/error", locals: { message: message })
  end

  def render_rate_limited
    respond_to do |format|
      format.turbo_stream { render_error("Too many attempts. Please try again later.") }
      format.html { redirect_to root_path, alert: "Too many attempts. Please try again later." }
    end
  end
end
