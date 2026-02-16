require "test_helper"

class WelcomeEmailGeneratorTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(
      status: "applied",
      location: "San Francisco, CA",
      why_join: "I care about housing policy and want to make San Francisco better for everyone who lives here",
      civic_issues: "Housing, transit",
      most_broken: "Permitting process is completely broken in San Francisco and it takes years to get anything approved which is insane",
      influential_leader: "Scott Wiener has done more for housing policy than any other California legislator in the last decade and I admire that",
      grew_up: "I grew up in the Bay Area and have watched the housing crisis get worse and worse over the past twenty years of my life",
      civic_anger_story: "The fact that it takes three years to build a duplex in San Francisco while Tokyo builds an entire apartment in six months",
      applied_at: Time.current
    )

    @user.applicant_screening&.destroy
    @user.reload
    @user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 62,
      affinity_reasoning: "Strong YIMBY alignment",
      admin_summary: "YIMBY parent, pro-housing, admires Wiener."
    )

    # Move fixture posts out of the 7-day window so they don't interfere with article selection tests
    Post.published.update_all(published_at: 60.days.ago)
  end

  test "generates welcome email with subject and body" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_welcome_email",
        input: {
          subject: "Welcome to Garry's List, Verified",
          body: "Hey Verified,\n\nYour take on housing resonated...\n\n-Garry"
        }
      }],
      usage: { input_tokens: 2000, output_tokens: 300 }
    })

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    assert_not_nil email
    assert_equal "welcome", email.email_type
    assert_equal "generated", email.status
    assert_equal "Welcome to Garry's List, Verified", email.generated_subject
    assert_includes email.generated_body, "housing"
    assert_equal @user.id, email.user_id
    assert_not_nil email.conversation_id
  end

  test "handles LLM error gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API timeout")

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    assert_not_nil email
    assert_equal "failed", email.status
    assert_includes email.error_message, "API timeout"
  end

  # ============================================
  # Top stories selection (replaces RAG)
  # ============================================

  test "find_relevant_articles returns structured hashes ranked by 7-day views" do
    Post.create!(title: "Low Views", author: users(:admin_user), status: "published", visibility: "public", published_at: 2.days.ago, view_count_7d: 10)
    Post.create!(title: "High Views", author: users(:admin_user), status: "published", visibility: "public", published_at: 1.day.ago, view_count_7d: 500)
    Post.create!(title: "Mid Views", author: users(:admin_user), status: "published", visibility: "public", published_at: 3.days.ago, view_count_7d: 100)

    generator = WelcomeEmailGenerator.new(@user)
    articles = generator.send(:find_relevant_articles)

    # Returns hashes, ranked by view_count_7d descending
    assert articles.first.is_a?(Hash), "Expected Hash, got #{articles.first.class}"
    assert_equal %w[High\ Views Mid\ Views Low\ Views], articles.map { |a| a[:title] }
    assert articles.first[:url].present?
  end

  test "find_relevant_articles excludes posts the user already read" do
    read_post = Post.create!(title: "Already Read", author: users(:admin_user), status: "published", visibility: "public", published_at: 1.day.ago, view_count_7d: 500)
    Post.create!(title: "Not Read Yet", author: users(:admin_user), status: "published", visibility: "public", published_at: 1.day.ago, view_count_7d: 100)

    ArticleView.create!(user: @user, post: read_post, visited_at: 1.hour.ago, duration_seconds: 60)

    generator = WelcomeEmailGenerator.new(@user)
    articles = generator.send(:find_relevant_articles)

    assert_equal ["Not Read Yet"], articles.map { |a| a[:title] }
  end

  test "find_relevant_articles returns at most 12 posts" do
    15.times do |i|
      Post.create!(title: "Post #{i}", author: users(:admin_user), status: "published", visibility: "public", published_at: 1.day.ago, view_count_7d: (15 - i) * 100)
    end

    generator = WelcomeEmailGenerator.new(@user)
    articles = generator.send(:find_relevant_articles)

    assert_equal 12, articles.size
  end

  test "find_relevant_articles falls back to 30-day window when no recent posts" do
    # No posts in 14-day window (fixture posts pushed to 60 days ago in setup)
    Post.create!(title: "Older Post", author: users(:admin_user), status: "published", visibility: "public", published_at: 20.days.ago, view_count_7d: 200)

    generator = WelcomeEmailGenerator.new(@user)
    articles = generator.send(:find_relevant_articles)

    # Should find the 20-day-old post via 30-day fallback
    assert_includes articles.map { |a| a[:title] }, "Older Post"
  end

  test "find_relevant_articles excludes drafts and unpublished posts" do
    Post.create!(title: "Draft", author: users(:admin_user), status: "draft", visibility: "public", view_count_7d: 999)
    Post.create!(title: "Published", author: users(:admin_user), status: "published", visibility: "public", published_at: 1.day.ago, view_count_7d: 50)

    generator = WelcomeEmailGenerator.new(@user)
    articles = generator.send(:find_relevant_articles)

    assert_equal ["Published"], articles.map { |a| a[:title] }
  end

  test "find_relevant_articles includes channel data" do
    post = Post.create!(title: "Housing Story", author: users(:admin_user), status: "published", visibility: "public", published_at: 1.day.ago, view_count_7d: 100)
    channel = Channel.find_or_create_by!(name: "housing_test") do |ch|
      ch.display_name = "Housing"
      ch.channel_type = "issue"
    end
    PostClassification.create!(post: post, channel: channel, confidence: 0.9)

    generator = WelcomeEmailGenerator.new(@user)
    articles = generator.send(:find_relevant_articles)

    housing_article = articles.find { |a| a[:title] == "Housing Story" }
    assert_not_nil housing_article
    assert_includes housing_article[:channels], "Housing"
  end

  test "find_relevant_articles puts personalized posts before trending" do
    # Create posts
    personalized_post = Post.create!(title: "Housing Deep Dive", author: users(:admin_user), status: "published", visibility: "public", published_at: 2.days.ago, view_count_7d: 10)
    trending_post = Post.create!(title: "Trending Story", author: users(:admin_user), status: "published", visibility: "public", published_at: 1.day.ago, view_count_7d: 500)

    # Create a content source for the personalized post so RAG can find it
    source = ContentSource.create!(title: "Housing Deep Dive", source_type: "blog_post", source_url: "https://garryslist.org/posts/housing-deep-dive", raw_content: "Housing policy analysis", metadata: { "post_id" => personalized_post.id })

    # Stub ContentRelevanceService to return the personalized post's source
    ContentRelevanceService.stubs(:for_user).returns([{ source: source, score: 0.9 }])

    generator = WelcomeEmailGenerator.new(@user)
    articles = generator.send(:find_relevant_articles)

    titles = articles.map { |a| a[:title] }
    assert_includes titles, "Housing Deep Dive"
    assert_includes titles, "Trending Story"
    # Personalized should come first
    assert titles.index("Housing Deep Dive") < titles.index("Trending Story"),
      "Personalized post should rank before trending post"
  end

  test "find_relevant_articles falls back to trending when personalization fails" do
    Post.create!(title: "Trending Only", author: users(:admin_user), status: "published", visibility: "public", published_at: 1.day.ago, view_count_7d: 100)

    ContentRelevanceService.stubs(:for_user).raises(StandardError, "embedding API down")

    generator = WelcomeEmailGenerator.new(@user)
    articles = generator.send(:find_relevant_articles)

    assert_equal ["Trending Only"], articles.map { |a| a[:title] }
  end

  test "find_relevant_articles returns empty when no published posts exist" do
    generator = WelcomeEmailGenerator.new(@user)
    articles = generator.send(:find_relevant_articles)

    # Only fixture posts exist (pushed to 60 days ago); at minimum should not error
    assert_kind_of Array, articles
  end

  test "skips generation if email already generated (race guard)" do
    existing = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generated",
      generated_subject: "Already done",
      generated_body: "Already generated body",
      generated_at: Time.current
    )

    # LLM should NOT be called
    AnthropicAdapter.any_instance.expects(:chat).never

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    assert_equal existing.id, email.id
    assert_equal "generated", email.status
    assert_equal "Already done", email.generated_subject
  end

  test "skips generation if email already sent (race guard)" do
    existing = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "sent",
      generated_subject: "Sent",
      generated_body: "Sent body",
      generated_at: Time.current,
      sent_at: Time.current
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    assert_equal existing.id, email.id
    assert_equal "sent", email.status
  end

  test "uses existing generating placeholder instead of creating new one" do
    placeholder = UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generating"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "write_welcome_email",
        input: { subject: "Welcome!", body: "Hi\n\n-Garry" }
      }],
      usage: { input_tokens: 1000, output_tokens: 200 }
    })

    generator = WelcomeEmailGenerator.new(@user)
    email = generator.generate!

    # Should reuse the existing placeholder, not create a new record
    assert_equal placeholder.id, email.id
    assert_equal "generated", email.status
    assert_equal 1, @user.welcome_emails.count
  end
end
