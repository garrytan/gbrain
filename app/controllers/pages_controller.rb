class PagesController < ApplicationController
  allow_unauthenticated_access
  rate_limit to: 10, within: 3.minutes, only: :capture_email, with: -> { redirect_to root_path, alert: "Try again later." }

  def home
    if authenticated? && current_user
      # Logged-in users see feed of published posts
      @posts = Post.published.newest_first.limit(20)
      # Admins see up to 5 pending posts for inline review (newest content first)
      # Full list available at /posts/drafts
      if current_user.admin?
        @pending_posts = Post.pending_review.newest_first.limit(5)
        @total_pending_count = Post.pending_review.count
      else
        @pending_posts = []
        @total_pending_count = 0
      end
      @conversation = current_user.chat_conversations.first_or_create!
      @messages = @conversation.chat_messages.by_created
      @needs_greeting = @messages.empty?
      render :feed
    else
      # Anonymous users see recent posts on homepage
      @posts = Post.published.public_posts.newest_first.limit(10)
    end
  end

  def join
  end

  def terms
  end

  def privacy
  end

  def state_privacy
  end

  def manifesto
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
