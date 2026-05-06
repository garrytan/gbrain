class Outlet::PagesController < Outlet::BaseController
  allow_unauthenticated_access
  rate_limit to: 10, within: 3.minutes, only: :capture_email, with: -> { redirect_to root_path, alert: "Try again later." }

  def home
    @wide_layout = true
    @show_waitlist_modal = params[:waitlisted].present?
    if current_user&.admin? || Current.outlet&.view_path
      load_homepage_content
    else
      cache_hit = true
      self_healed = false
      @homepage_cached = Rails.cache.fetch(homepage_cache_key) do
        cache_hit = false
        load_homepage_content
        render_to_string(partial: "pages/homepage_body")
      end
      # Self-heal: if cache has stale empty content but posts exist, bust and rebuild
      if cache_hit && @homepage_cached.include?("No stories yet") && Post.for_outlet.published.exists?
        Rails.cache.delete(homepage_cache_key)
        self_healed = true
        @homepage_cached = Rails.cache.fetch(homepage_cache_key) do
          load_homepage_content
          render_to_string(partial: "pages/homepage_body")
        end
      end
      cache_status = self_healed ? "SELF-HEALED (stale empty)" : (cache_hit ? "HIT" : "MISS")
      Rails.logger.info "[CACHE] Homepage #{cache_status} (#{Current.outlet.outlet_key})"
    end
  end

  def feed
    if !authenticated? || !current_user
      redirect_to root_path
      return
    end

    @posts = Post.for_outlet.published.newest_first.includes(:featured_content_media, :channels).limit(20)
    if current_user&.admin?
      @pending_posts = Post.for_outlet.pending_review.newest_first.limit(5)
      @total_pending_count = Post.for_outlet.pending_review.count
    else
      @pending_posts = []
      @total_pending_count = 0
    end
    @conversation = current_user.chat_conversations.first_or_create!
    @messages = @conversation.chat_messages.by_created
    @needs_greeting = !current_user&.admin? && @messages.empty?
  end

  def blocked
    render layout: false
  end

  # join / terms / privacy / accessibility / about_us / state_privacy moved
  # out of this controller — they're now Sitepress pages under the active
  # outlet's tree (app/outlets/<outlet>/pages/) served by
  # Outlet::StaticPagesController. The team-members list that about_us
  # used to render has been inlined in the page itself. The POST /join
  # form-submit handler (capture_email) stays here.

  def capture_email
    email = params[:email]&.strip&.downcase

    if email.blank? || !email.match?(URI::MailTo::EMAIL_REGEXP)
      redirect_to root_path, alert: "Please enter a valid email address."
      return
    end

    user = User.find_by_email_or_canonical(email)

    if user
      # User already exists - send them to login
      redirect_to new_session_path, notice: "You already have an account. Please log in."
    else
      # New user - send them to apply
      redirect_to apply_path
    end
  end

  private

  def homepage_cache_key
    Outlets::PageCache.read_key(:homepage)
  end

  def load_homepage_content
    case Current.outlet&.outlet_key
    when "RootAccess" then load_root_access_homepage_content
    else                   load_garrys_list_homepage_content
    end
  end

  def load_garrys_list_homepage_content
    base = Post.for_outlet.published.with_homepage_preloads

    # ── Step 1: FEATURED (pinned items from PagePosition) ────
    # PagePositions are global; we filter the underlying Post/Story queries
    # by outlet so a pin to a GL post doesn't show on RA's homepage.
    pinned_page_positions = PagePosition.where(page: "homepage").to_a
    pinned_post_ids = pinned_page_positions.select { |pp| pp.positionable_type == "Post" }.map(&:positionable_id)
    pinned_story_ids = pinned_page_positions.select { |pp| pp.positionable_type == "Story" }.map(&:positionable_id)

    pinned_posts_by_id = pinned_post_ids.any? ? Post.for_outlet.published.where(id: pinned_post_ids).with_homepage_preloads.index_by(&:id) : {}
    pinned_stories_by_id = pinned_story_ids.any? ? Story.for_outlet.published.where(id: pinned_story_ids).with_homepage_preloads.index_by(&:id) : {}

    pinned = {}
    pinned_page_positions.each do |pp|
      item = pp.positionable_type == "Post" ? pinned_posts_by_id[pp.positionable_id] : pinned_stories_by_id[pp.positionable_id]
      pinned[pp.position] = item if item
    end
    pinned_ids = pinned_posts_by_id.keys

    has_view_data = Post.for_outlet.where("view_count_7d > 0").exists?

    # Hero: pinned position 1, or top most-read
    @hero_post = pinned[1]
    unless @hero_post
      @hero_post = if has_view_data
        base.except_ids(pinned_ids).with_featured_image.most_viewed_7d.first ||
          base.except_ids(pinned_ids).most_viewed_7d.first
      else
        base.except_ids(pinned_ids).newest_first.first
      end
    end

    # Featured headlines (positions 2-3) and featured cards (positions 4-5)
    @featured_headlines = [2, 3].filter_map { |pos| pinned[pos] }
    @featured_pair = [4, 5].filter_map { |pos| pinned[pos] }

    featured_ids = (pinned_ids + [@hero_post&.id]).compact.uniq

    # ── Step 2: MOST READ (left column) ──────────────────────
    @preview_posts = if has_view_data
      base.with_featured_image.except_ids(featured_ids).most_viewed_7d.limit(14).to_a
    else
      base.with_featured_image.except_ids(featured_ids).newest_first.limit(14).to_a
    end

    reserved_ids = (featured_ids + @preview_posts.map(&:id)).uniq

    # ── Step 3: LATEST (excluding featured + most read) ──────
    all_latest = base.except_ids(reserved_ids).newest_first.limit(50).to_a

    # Fill unfilled featured headline slots (positions 2-3) from latest
    [2, 3].each do |pos|
      next if pinned[pos]
      break unless all_latest.any?
      @featured_headlines << all_latest.shift
    end

    # Fill unfilled featured card slots (positions 4-5) from latest
    [4, 5].each do |pos|
      next if pinned[pos]
      break unless all_latest.any?
      @featured_pair << all_latest.shift
    end

    # Right column lead + rest
    @latest_lead = all_latest.shift
    @latest_posts = all_latest.take(25)

    # ── Step 4: TOP STORIES (published Story objects) ───────────
    # Exclude pinned stories (already shown in featured section) and
    # deduplicate by representative_post_id to avoid showing same image twice.
    top_story_candidates = Story.for_outlet.published.by_latest
      .where.not(id: pinned_story_ids)
      .with_homepage_preloads
      .limit(10).to_a

    seen_rep_ids = Set.new
    pinned_page_positions.each do |pp|
      if pp.positionable_type == "Post"
        seen_rep_ids << pp.positionable_id
      elsif pp.positionable_type == "Story"
        rep_id = pinned_stories_by_id[pp.positionable_id]&.representative_post_id
        seen_rep_ids << rep_id if rep_id
      end
    end
    @top_stories = top_story_candidates.select { |s|
      rep_id = s.representative_post_id
      rep_id.nil? || seen_rep_ids.add?(rep_id)
    }.first(5)

    # ── Step 5: MORE STORIES (chronological posts not shown above) ───
    # Collect IDs from all sections. Featured headlines/pair may contain
    # Stories (which won't match Post IDs, harmless in except_ids).
    all_used_ids = (featured_ids +
      @featured_headlines.filter_map { |i| i.id if i.is_a?(Post) } +
      @featured_pair.filter_map { |i| i.id if i.is_a?(Post) } +
      @preview_posts.map(&:id) +
      [@latest_lead&.id] + @latest_posts.map(&:id)).compact.uniq
    @more_posts = base.except_ids(all_used_ids).newest_first.limit(8).to_a

    # Legacy compatibility
    @featured_headline = @featured_headlines.first

    # Balance columns: trim right column to match left/center height
    @latest_posts = balance_latest_column

    # Channel sub-nav: sorted by number of published posts in this outlet
    @nav_channels = Channel.for_outlet.issues.active
      .joins(:posts).where(posts: { status: :published })
      .group(:id)
      .order("COUNT(posts.id) DESC")
      .limit(6)
  end

  # Slimmer loader for the RA homepage. Skips @latest_lead, @more_posts,
  # @featured_headline (legacy), balance_latest_column, and the @nav_channels
  # Channel JOIN+GROUP+COUNT — none of which the RA home view reads.
  def load_root_access_homepage_content
    base = Post.for_outlet.published.with_homepage_preloads

    pinned_page_positions = PagePosition.where(page: "homepage").to_a
    pinned_post_ids = pinned_page_positions.select { |pp| pp.positionable_type == "Post" }.map(&:positionable_id)
    pinned_story_ids = pinned_page_positions.select { |pp| pp.positionable_type == "Story" }.map(&:positionable_id)

    pinned_posts_by_id = pinned_post_ids.any? ? Post.for_outlet.published.where(id: pinned_post_ids).with_homepage_preloads.index_by(&:id) : {}
    pinned_stories_by_id = pinned_story_ids.any? ? Story.for_outlet.published.where(id: pinned_story_ids).with_homepage_preloads.index_by(&:id) : {}

    pinned = {}
    pinned_page_positions.each do |pp|
      item = pp.positionable_type == "Post" ? pinned_posts_by_id[pp.positionable_id] : pinned_stories_by_id[pp.positionable_id]
      pinned[pp.position] = item if item
    end
    pinned_ids = pinned_posts_by_id.keys

    has_view_data = Post.for_outlet.where("view_count_7d > 0").exists?

    @hero_post = pinned[1]
    unless @hero_post
      @hero_post = if has_view_data
        base.except_ids(pinned_ids).with_featured_image.most_viewed_7d.first ||
          base.except_ids(pinned_ids).most_viewed_7d.first
      else
        base.except_ids(pinned_ids).newest_first.first
      end
    end

    @featured_headlines = [2, 3].filter_map { |pos| pinned[pos] }
    @featured_pair = [4, 5].filter_map { |pos| pinned[pos] }

    featured_ids = (pinned_ids + [@hero_post&.id]).compact.uniq

    @preview_posts = if has_view_data
      base.with_featured_image.except_ids(featured_ids).most_viewed_7d.limit(8).to_a
    else
      base.with_featured_image.except_ids(featured_ids).newest_first.limit(8).to_a
    end

    reserved_ids = (featured_ids + @preview_posts.map(&:id)).uniq
    all_latest = base.except_ids(reserved_ids).newest_first.limit(20).to_a

    [2, 3].each do |pos|
      next if pinned[pos]
      break unless all_latest.any?
      @featured_headlines << all_latest.shift
    end

    [4, 5].each do |pos|
      next if pinned[pos]
      break unless all_latest.any?
      @featured_pair << all_latest.shift
    end

    @latest_posts = all_latest.first(8)

    top_story_candidates = Story.for_outlet.published.by_latest
      .where.not(id: pinned_story_ids)
      .with_homepage_preloads
      .limit(10).to_a

    seen_rep_ids = Set.new
    pinned_page_positions.each do |pp|
      if pp.positionable_type == "Post"
        seen_rep_ids << pp.positionable_id
      elsif pp.positionable_type == "Story"
        rep_id = pinned_stories_by_id[pp.positionable_id]&.representative_post_id
        seen_rep_ids << rep_id if rep_id
      end
    end
    @top_stories = top_story_candidates.select { |s|
      rep_id = s.representative_post_id
      rep_id.nil? || seen_rep_ids.add?(rep_id)
    }.first(6)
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

    target = [left_h, center_h].max

    # Right column heights (220px wide — text wraps heavily on narrow col):
    #   Lead card: image(147) + headline(60) + TLDR(80) + spacing(24) ≈ 310px
    #   Compact card: h-16(64) + mb-4(16) + headline wrap ≈ 105px
    #   Headline bullet: 3-4 lines on narrow col + space-y-3(12) ≈ 50px
    height = 24 + 310  # header + lead card
    count = 1

    @latest_posts.drop(1).each_with_index do |_post, i|
      pos_in_group = i % 6
      item_h = pos_in_group == 0 ? 105 : 50  # compact card vs headline bullet
      break if height + item_h > target
      height += item_h
      count += 1
    end

    # Minimum: 1 lead + 1 compact card + 5 bullets = 7 items
    @latest_posts.take([count, 7].max)
  end
end
