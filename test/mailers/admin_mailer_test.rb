require "test_helper"

class AdminMailerTest < ActionMailer::TestCase
  setup do
    @user = users(:regular_user)
    @membership = @user.create_membership!(
      status: "draft",
      membership_type: "standard",
      activation_source: "test"
    )
    @screening = @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 72,
      affinity_reasoning: "Strong pro-housing signal in tweets and essays. Active civic participant.",
      flags: [
        { "category" => "pro_housing", "severity" => "positive", "detail" => "Multiple tweets advocating for zoning reform" },
        { "category" => "union_ties", "severity" => "low", "detail" => "Mentioned supporting teacher unions" }
      ],
      screened_at: Time.current
    )
    @x_connection = @user.social_connections.create!(
      provider: "x",
      uid: "99999",
      username: "testuser",
      display_name: "Test User",
      verified_at: Time.current
    )
    @linkedin_connection = @user.social_connections.create!(
      provider: "linkedin",
      uid: "linkedin-99999",
      profile_url: "https://linkedin.com/in/testuser",
      display_name: "Test User",
      verified_at: Time.current
    )
  end

  test "sends from notifications subdomain" do
    email = AdminMailer.new_applicant_screened(@user)
    assert_includes email.from.first, "@#{AppConstants.email_domain(:notifications)}"
  end

  test "sends to all admins except admin@garryslist.org" do
    # admin_user fixture already has admin@garryslist.org — use it as the excluded admin
    excluded_admin = users(:admin_user)

    email = AdminMailer.new_applicant_screened(@user)

    admin_emails = User.where(admin: true).where.not(email_address: "admin@garryslist.org").pluck(:email_address)
    assert_equal admin_emails.sort, email.to.sort
    assert_not_includes email.to, "admin@garryslist.org"
  end

  test "subject includes user name and score" do
    email = AdminMailer.new_applicant_screened(@user)

    assert_includes email.subject, @user.name
    assert_includes email.subject, "72"
  end

  test "body includes applicant info" do
    email = AdminMailer.new_applicant_screened(@user)
    html = email.html_part.body.to_s

    assert_includes html, @user.name
    assert_includes html, @user.email_address
    assert_includes html, "https://x.com/testuser"
    assert_includes html, "https://linkedin.com/in/testuser"
    assert_includes html, "72"
    assert_includes html, "Strong pro-housing signal"
    assert_includes html, "pro_housing"
    assert_includes html, "union_ties"
    assert_includes html, "Review Application"
  end

  test "links use https protocol" do
    email = AdminMailer.new_applicant_screened(@user)
    html = email.html_part.body.to_s

    # Test that Rails-generated URLs (review link) use https.
    # Exclude external links (x.com, linkedin) and the unsubscribe footer link
    # which uses AppConstants.site_base_url (http://localhost:3000 in test env).
    internal_urls = html.scan(/href="(https?:\/\/[^"]*)"/).flatten
      .reject { |url| url.include?("x.com") || url.include?("linkedin.com") || url.include?("/account") }
    assert internal_urls.any?, "Email should contain internal links"
    internal_urls.each do |url|
      assert url.start_with?("https://"), "Expected https URL, got: #{url}"
    end
  end

  test "localhost links use http protocol not https" do
    # ApplicationMailer reads protocol from Rails config (immutable, parallel-safe).
    # Stub the config to simulate development environment (localhost + http).
    dev_options = { host: "localhost", port: 3000, protocol: "http" }
    original_options = ActionMailer::Base.default_url_options.dup
    Rails.application.config.action_mailer.stubs(:default_url_options).returns(dev_options)
    ActionMailer::Base.default_url_options = dev_options

    email = AdminMailer.new_applicant_screened(@user)
    html = email.html_part.body.to_s

    internal_urls = html.scan(/href="(https?:\/\/[^"]*)"/).flatten
      .select { |url| url.include?("localhost") }
    assert internal_urls.any?, "Email should contain localhost links"
    internal_urls.each do |url|
      assert url.start_with?("http://"), "Expected http:// for localhost, got: #{url}"
    end
  ensure
    ActionMailer::Base.default_url_options = original_options
  end

  test "text part includes applicant info" do
    email = AdminMailer.new_applicant_screened(@user)
    text = email.text_part.body.to_s

    assert_includes text, @user.name
    assert_includes text, @user.email_address
    assert_includes text, "https://x.com/testuser"
    assert_includes text, "https://linkedin.com/in/testuser"
    assert_includes text, "72"
    assert_includes text, "Strong pro-housing signal"
  end

  test "works without social connections" do
    @x_connection.destroy!
    @linkedin_connection.destroy!

    email = AdminMailer.new_applicant_screened(@user.reload)
    html = email.html_part.body.to_s

    assert_includes html, @user.name
    assert_includes html, @user.email_address
    assert_not_includes html, "x.com"
    assert_not_includes html, "linkedin.com"
  end

  test "works without screening flags" do
    @screening.update!(flags: [])

    email = AdminMailer.new_applicant_screened(@user)
    html = email.html_part.body.to_s

    assert_includes html, @user.name
    assert_not_includes html, "Flags"
  end

  # Post draft ready email tests
  test "post_draft_ready sends to post author only" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "SF Housing Crisis Deepens",
      subtitle: "New data shows alarming trends",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author
    )

    email = AdminMailer.post_draft_ready(post)

    assert_equal [author.email_address], email.to
  end

  test "post_draft_ready subject without fact-check uses original format" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "A Very Long Title That Should Be Truncated Because It Exceeds Sixty Characters In Length",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author
    )

    email = AdminMailer.post_draft_ready(post)

    assert_includes email.subject, "Draft ready:"
    assert_not_includes email.subject, "(clean)"
    assert_not_includes email.subject, "issue"
  end

  test "post_draft_ready subject includes issue count when red items exist" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "Bay Area Transit Expansion",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author,
      structured_content: {
        "body" => "Some article body text here.",
        "fact_check" => {
          "summary" => { "actionable" => 3, "advisory" => 1, "verified" => 10 },
          "items" => []
        }
      }
    )

    email = AdminMailer.post_draft_ready(post)

    assert_includes email.subject, "(3 issues)"
  end

  test "post_draft_ready subject says clean when no red items" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "Bay Area Transit Expansion",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author,
      structured_content: {
        "body" => "Some article body text here.",
        "fact_check" => {
          "summary" => { "actionable" => 0, "advisory" => 0, "verified" => 15 },
          "items" => []
        }
      }
    )

    email = AdminMailer.post_draft_ready(post)

    assert_includes email.subject, "(clean)"
  end

  test "post_draft_ready HTML body includes title and review link" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "Bay Area Transit Expansion",
      subtitle: "BART extends to San Jose",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author
    )

    email = AdminMailer.post_draft_ready(post)
    html = email.html_part.body.to_s

    assert_includes html, "Bay Area Transit Expansion"
    assert_includes html, "BART extends to San Jose"
    assert_includes html, author.name
    assert_includes html, "Review Draft"
  end

  test "post_draft_ready HTML includes fact-check summary and red items" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "Bay Area Transit Expansion",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author,
      structured_content: {
        "body" => "Some article body text here.",
        "fact_check" => {
          "summary" => { "actionable" => 2, "advisory" => 1, "verified" => 10 },
          "items" => [
            { "severity" => "red", "category" => "factual_error", "commentary" => "Vote count was 7-4, not 8-3" },
            { "severity" => "red", "category" => "broken_link", "commentary" => "Link to city website returns 404" },
            { "severity" => "yellow", "category" => "missing_context", "commentary" => "Should mention the 2024 amendment" },
            { "severity" => "green", "category" => "verified", "commentary" => "Median home price confirmed" }
          ]
        }
      }
    )

    email = AdminMailer.post_draft_ready(post)
    html = email.html_part.body.to_s

    # Summary badges
    assert_includes html, "2 actionable"
    assert_includes html, "1 advisory"
    assert_includes html, "10 verified"

    # Red items shown with commentary
    assert_includes html, "Factual error"
    assert_includes html, "Vote count was 7-4, not 8-3"
    assert_includes html, "Broken link"

    # Green items NOT listed individually
    assert_not_includes html, "Median home price confirmed"
  end

  test "post_draft_ready HTML gracefully degrades without fact-check" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "Bay Area Transit Expansion",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author,
      structured_content: { "body" => "Some body text" }
    )

    email = AdminMailer.post_draft_ready(post)
    html = email.html_part.body.to_s

    assert_includes html, "Bay Area Transit Expansion"
    assert_includes html, "Review Draft"
    # No crash, no fact-check section
    assert_not_includes html, "actionable"
    assert_not_includes html, "advisory"
  end

  test "post_draft_ready HTML includes word count, tier, cost, channels" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "Bay Area Transit Expansion",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author,
      generation_tier: "revise",
      cached_cost_cents: 350,
      structured_content: {
        "body" => "word " * 1200,
        "read_time_minutes" => 5,
        "channels" => ["Housing", "Transportation"]
      }
    )

    email = AdminMailer.post_draft_ready(post)
    html = email.html_part.body.to_s

    assert_includes html, "1,200"  # word count with delimiter
    assert_includes html, "5 min read"
    assert_includes html, "revise"
    assert_includes html, "$3.50"
    assert_includes html, "Housing"
    assert_includes html, "Transportation"
  end

  test "post_draft_ready text part includes title and review URL" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "Bay Area Transit Expansion",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author
    )

    email = AdminMailer.post_draft_ready(post)
    text = email.text_part.body.to_s

    assert_includes text, "Bay Area Transit Expansion"
    assert_includes text, author.name
    assert_includes text, "Review:"
  end

  test "post_draft_ready text part includes fact-check summary" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "Bay Area Transit Expansion",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author,
      structured_content: {
        "body" => "Some body text here.",
        "fact_check" => {
          "summary" => { "actionable" => 2, "advisory" => 1, "verified" => 10 },
          "items" => [
            { "severity" => "red", "category" => "factual_error", "commentary" => "Vote count was wrong" }
          ]
        }
      }
    )

    email = AdminMailer.post_draft_ready(post)
    text = email.text_part.body.to_s

    assert_includes text, "2 actionable"
    assert_includes text, "1 advisory"
    assert_includes text, "10 verified"
    assert_includes text, "Factual error"
    assert_includes text, "Vote count was wrong"
  end

  test "post_draft_ready skips notification for external content with byline_override" do
    author = users(:garry_tan)
    post = Post.create!(
      title: "External Content Post",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author,
      byline_override: "Kane Sutter"
    )

    email = AdminMailer.post_draft_ready(post)

    assert_nil email.to, "Should not send draft-ready email for external content with byline_override"
  end

  test "post_draft_ready still sends when byline_override is set but author is not Garry" do
    author = users(:regular_user)
    post = Post.create!(
      title: "Non-Garry Author Post",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: author,
      byline_override: "Someone Else"
    )

    email = AdminMailer.post_draft_ready(post)

    assert_equal [author.email_address], email.to
  end

  test "post_draft_ready skips gracefully when author is deleted" do
    post = Post.create!(
      title: "Orphaned Post",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      author: users(:garry_tan)
    )
    post.stubs(:author).returns(nil)

    email = AdminMailer.post_draft_ready(post)

    assert_nil email.to, "Should not send when author is nil"
  end

  # Knowledge gaps email tests
  test "weekly_knowledge_gaps sends to admins" do
    gaps = [
      { entity_name: "BART", entity_type: "issue", mention_count: 5, user_count: 3,
        sample_contexts: ["BART is always late"], summary: "Transit concerns" }
    ]

    email = AdminMailer.weekly_knowledge_gaps(gaps, period_start: 7.days.ago, period_end: Time.current)

    admin_emails = User.where(admin: true).where.not(email_address: "admin@garryslist.org").pluck(:email_address)
    assert_equal admin_emails.sort, email.to.sort
  end

  test "weekly_knowledge_gaps subject includes gap count" do
    gaps = [
      { entity_name: "BART", entity_type: "issue", mention_count: 5, user_count: 3, sample_contexts: [] },
      { entity_name: "London Breed", entity_type: "politician", mention_count: 2, user_count: 1, sample_contexts: [] }
    ]

    email = AdminMailer.weekly_knowledge_gaps(gaps, period_start: 7.days.ago, period_end: Time.current)

    assert_includes email.subject, "2 entities"
  end

  test "weekly_knowledge_gaps body includes entity details" do
    gaps = [
      { entity_name: "BART", entity_type: "issue", mention_count: 5, user_count: 3,
        sample_contexts: ["BART is always late", "BART funding concerns"] }
    ]

    email = AdminMailer.weekly_knowledge_gaps(gaps, period_start: 7.days.ago, period_end: Time.current)
    html = email.html_part.body.to_s

    assert_includes html, "BART"
    assert_includes html, "issue"
    assert_includes html, "BART is always late"
  end

  test "weekly_knowledge_gaps text part includes entity details" do
    gaps = [
      { entity_name: "BART", entity_type: "issue", mention_count: 5, user_count: 3,
        sample_contexts: ["BART reliability issues"] }
    ]

    email = AdminMailer.weekly_knowledge_gaps(gaps, period_start: 7.days.ago, period_end: Time.current)
    text = email.text_part.body.to_s

    assert_includes text, "BART"
    assert_includes text, "issue"
    assert_includes text, "BART reliability issues"
  end

  # ─── Story Finder digest ────────────────────────────

  test "story_finder_digest sends to admins with correct subject" do
    scan = create_scan_with_clusters
    email = AdminMailer.story_finder_digest(scan)

    admin_emails = User.where(admin: true).where.not(email_address: "admin@garryslist.org").pluck(:email_address)
    assert_equal admin_emails.sort, email.to.sort
    assert_includes email.subject, "Story Finder"
    assert_includes email.subject, scan.created_at.strftime("%b %d")
  end

  test "story_finder_digest body includes cluster headlines and channels" do
    scan = create_scan_with_clusters
    email = AdminMailer.story_finder_digest(scan)
    html = email.html_part.body.to_s

    assert_includes html, "Housing Breakthrough"
    assert_includes html, CGI.escapeHTML(channels(:housing).display_name)
    assert_includes html, "85"
    assert_includes html, "View in Story Finder"
  end

  test "story_finder_digest text part includes cluster headlines" do
    scan = create_scan_with_clusters
    email = AdminMailer.story_finder_digest(scan)
    text = email.text_part.body.to_s

    assert_includes text, "Housing Breakthrough"
    assert_includes text, "85"
    assert_includes text, "View in Story Finder"
  end

  test "story_finder_digest with no visible clusters still generates" do
    scan = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current, channel_id: nil)
    scan.update!(article_count: 0, cluster_count: 0)

    email = AdminMailer.story_finder_digest(scan)
    html = email.html_part.body.to_s
    assert_includes html, "No clusters found"
  end

  # ─── Bookmark folder assigned ──────────────────────────

  test "bookmark_folder_assigned sends to specified recipient" do
    folder = bookmark_folders(:editor_review)
    recipient = users(:garry_tan)
    note = PostNote.create!(
      post: posts(:draft_post),
      author: users(:admin_user),
      bookmark_folder: folder
    )

    email = AdminMailer.bookmark_folder_assigned(note, recipient)

    assert_equal [recipient.email_address], email.to
  end

  test "bookmark_folder_assigned subject includes folder name and post title" do
    folder = bookmark_folders(:editor_review)
    post_record = posts(:draft_post)
    recipient = users(:garry_tan)
    note = PostNote.create!(post: post_record, author: users(:admin_user), bookmark_folder: folder)

    email = AdminMailer.bookmark_folder_assigned(note, recipient)

    assert_includes email.subject, "Ready for Editor Review"
    assert_includes email.subject, post_record.title.truncate(60)
  end

  test "bookmark_folder_assigned body includes post title and bookmarker name" do
    folder = bookmark_folders(:editor_review)
    recipient = users(:garry_tan)
    note = PostNote.create!(
      post: posts(:draft_post),
      author: users(:admin_user),
      bookmark_folder: folder
    )

    email = AdminMailer.bookmark_folder_assigned(note, recipient)
    html = email.html_part.body.to_s

    assert_includes html, posts(:draft_post).title
    assert_includes html, users(:admin_user).name
    assert_includes html, "Review Post"
  end

  # ─── List-Unsubscribe header absence ──────────────────

  test "new_applicant_screened does NOT include List-Unsubscribe header" do
    email = AdminMailer.new_applicant_screened(@user)
    assert_nil email["List-Unsubscribe"], "Transactional email should not have List-Unsubscribe"
  end

  private

  def create_scan_with_clusters
    channel = channels(:housing)
    scan = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current, channel_id: nil)
    article = scan.news_scan_articles.create!(channel: channel, url: "https://example.com/housing-breakthrough", title: "Housing Breakthrough")
    scan.news_scan_clusters.create!(
      channel: channel, headline: "Housing Breakthrough", worthiness_score: 85,
      article_ids: [article.id], why_interesting: "Major housing policy shift",
      evidence_preview: [{ "title" => "SF Housing Bill Passes", "url" => "https://example.com/bill" }]
    )
    scan.update!(article_count: 1, cluster_count: 1)
    scan
  end
end
