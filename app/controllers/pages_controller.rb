class PagesController < ApplicationController
  allow_unauthenticated_access
  rate_limit to: 10, within: 3.minutes, only: :capture_email, with: -> { redirect_to root_path, alert: "Try again later." }

  def home
    if authenticated? && current_user
      # Logged-in users see personalized feed
      @feed = UserFeedService.new(current_user).cached_feed
      @conversation = current_user.chat_conversations.first_or_create!
      @messages = @conversation.chat_messages.by_created
      @needs_greeting = @messages.empty?
      render :feed
    else
      # Anonymous users see default feed on homepage
      @feed = DefaultFeedService.cached_feed
      @recent_posts = Post.published.public_posts.by_published_at.limit(3)
    end
  end

  def join
  end

  def capture_email
    email = params[:email]&.strip&.downcase

    if email.blank? || !email.match?(URI::MailTo::EMAIL_REGEXP)
      redirect_to root_path, alert: "Please enter a valid email address."
      return
    end

    user = User.find_by(email_address: email)

    if user
      if user.needs_password?
        # User exists but hasn't completed signup - send them to complete it
        redirect_to new_registration_path(email: email)
      else
        # User already has an account - send them to login
        redirect_to new_session_path, notice: "You already have an account. Please log in."
      end
    else
      # Create new user with just email
      user = User.create(email_address: email)
      if user.persisted?
        redirect_to new_registration_path(email: email)
      else
        redirect_to root_path, alert: "Something went wrong. Please try again."
      end
    end
  end
end
