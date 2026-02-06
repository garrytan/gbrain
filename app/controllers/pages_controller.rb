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

    # Load pinned posts by position
    pinned = Post.pinned_by_position
    pinned_ids = pinned.values.map(&:id)

    # Check if we have view data for most_viewed fallback
    has_view_data = Post.where("view_count_7d > 0").exists?

    # Get all latest posts upfront, EXCLUDING all pinned posts
    # (pinned posts will be placed in their designated positions)
    all_latest = base.except_ids(pinned_ids).newest_first.includes(:channels).limit(50).to_a

    # Position 1 (Hero): pinned OR top most read (excluding other pinned posts)
    @hero_post = pinned[1]
    unless @hero_post
      @hero_post = if has_view_data
        base.except_ids(pinned_ids).with_featured_image.most_viewed_7d.first ||
          base.except_ids(pinned_ids).most_viewed_7d.first
      else
        all_latest.first
      end
    end
    used_ids << @hero_post.id if @hero_post

    # Filter out hero from latest pool
    latest_pool = all_latest.reject { |p| used_ids.include?(p.id) }

    # Right column lead: Latest #1 (top right prominent position)
    @latest_lead = latest_pool.shift
    used_ids << @latest_lead.id if @latest_lead

    # Positions 2-3: Featured headlines (pinned OR Latest #2, #3)
    @featured_headlines = []
    [2, 3].each do |pos|
      if pinned[pos]
        @featured_headlines << pinned[pos]
        used_ids << pinned[pos].id
      elsif latest_pool.any?
        post = latest_pool.shift
        @featured_headlines << post
        used_ids << post.id
      end
    end

    # Positions 4-5: Featured cards (pinned OR Latest #4, #5)
    @featured_pair = []
    [4, 5].each do |pos|
      if pinned[pos]
        @featured_pair << pinned[pos]
        used_ids << pinned[pos].id
      elsif latest_pool.any?
        post = latest_pool.shift
        @featured_pair << post
        used_ids << post.id
      end
    end

    # Right column rest: Latest #6+ (continues from pool)
    @latest_posts = latest_pool.take(25)
    used_ids += @latest_posts.map(&:id)

    # Left column: most viewed last 7 days with images (excluding all used)
    @preview_posts = if has_view_data
      base.with_featured_image.except_ids(used_ids).most_viewed_7d.includes(:channels).limit(14)
    else
      base.with_featured_image.except_ids(used_ids).newest_first.includes(:channels).limit(14)
    end
    used_ids += @preview_posts.pluck(:id)

    # Extra center content: fill remaining space with more stories
    remaining = base.except_ids(used_ids).newest_first.includes(:channels)
    @center_extra = remaining.take(8)

    # Legacy: for backwards compatibility with existing views
    @featured_headline = @featured_headlines.first

    # Balance columns: trim right column to match left/center height
    @latest_posts = balance_latest_column

    # Channel sub-nav: sorted by number of published posts
    @nav_channels = Channel.issues.active
      .joins(:posts).where(posts: { status: :published })
      .group(:id)
      .order("COUNT(posts.id) DESC")
      .limit(6)
  end

  # Estimate pixel heights to balance the 3-column desktop layout.
  # The right column (220px wide) renders taller per item than the left (280px)
  # because text wraps more on the narrow column.
  def balance_latest_column
    return @latest_posts if @latest_posts.size <= 2

    # Left column: header + preview items (each ~72px: 64px image + 8px padding)
    left_h = 24 + @preview_posts.size * 72

    # Center column "above the fold" only (hero + featured row, NOT More Stories)
    center_h = 0
    center_h += 440 if @hero_post        # hero card
    center_h += 15                         # gap
    center_h += 90 if @featured_headline   # headline row
    center_h += 200 if @featured_pair.any? # 2 featured cards

    target = [ left_h, center_h ].max

    # Right column heights (220px wide — text wraps more than left column):
    #   Lead card: image(147) + headline(48) + TLDR(60) + spacing(24) ≈ 280px
    #   Compact card: h-16(64) + mb-4(16) = 80px
    #   Headline bullet: 2-3 lines on narrow col + space-y-3(12) ≈ 44px
    height = 24 + 280  # header + lead card
    count = 1

    @latest_posts.drop(1).each_with_index do |_post, i|
      pos_in_group = i % 6
      item_h = pos_in_group == 0 ? 96 : 44  # compact card vs headline bullet
      break if height + item_h > target
      height += item_h
      count += 1
    end

    # Minimum: 1 lead + 1 compact card + 5 bullets = 7 items
    @latest_posts.take([ count, 7 ].max)
  end
end
