class PagesController < ApplicationController
  allow_unauthenticated_access
  rate_limit to: 10, within: 3.minutes, only: :capture_email, with: -> { redirect_to root_path, alert: "Try again later." }

  def home
    @wide_layout = true
    load_homepage_content
  end

  def feed
    if !authenticated? || !current_user
      redirect_to root_path
      return
    end

    @posts = Post.published.newest_first.limit(20)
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
  end

  # Old chat-focused homepage preserved at /homepage2
  def home_v1
    @posts = Post.published.public_posts.newest_first.limit(10)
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

  private

  def load_homepage_content
    base = Post.for_homepage
    used_ids = []

    # Hero: pinned post with image, or fallback to most recent with image
    @hero_post = base.with_featured_image.pinned.first || base.with_featured_image.newest_first.first
    used_ids << @hero_post.id if @hero_post

    # Left column: most viewed last 7 days with images (excluding hero)
    # Fallback: if all view_count_7d = 0 (cold start), use newest_first
    has_view_data = Post.where("view_count_7d > 0").exists?
    @preview_posts = if has_view_data
      base.with_featured_image.except_ids(used_ids).most_viewed_7d.includes(:channels).limit(13)
    else
      base.with_featured_image.except_ids(used_ids).newest_first.includes(:channels).limit(13)
    end
    used_ids += @preview_posts.pluck(:id)

    # Right column: most recent (excluding hero + preview cards)
    @latest_posts = base.except_ids(used_ids).newest_first.includes(:channels).limit(18)
    used_ids += @latest_posts.pluck(:id)

    # Featured row below hero: 1 full-width headline + 2 side-by-side cards + all remaining
    remaining = base.except_ids(used_ids).newest_first.includes(:channels)
    @featured_headline = remaining.first
    @featured_pair = remaining.drop(1).take(2)
    @center_extra = remaining.drop(3)

    # Channel sub-nav: sorted by number of published posts
    @nav_channels = Channel.issues.active
      .joins(:posts).where(posts: { status: :published })
      .group(:id)
      .order("COUNT(posts.id) DESC")
      .limit(6)
  end
end
