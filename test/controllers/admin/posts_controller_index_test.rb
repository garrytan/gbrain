require "test_helper"

class Admin::PostsControllerIndexTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @old_post = Post.create!(
      title: "Old Post Admin",
      status: "draft",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )

    @new_post = Post.create!(
      title: "New Post Admin",
      status: "draft",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin
    )
  end

  test "index returns posts in newest_first order" do
    get admin_posts_path

    assert_response :success

    new_post_position = response.body.index(@new_post.title)
    old_post_position = response.body.index(@old_post.title)

    assert_not_nil new_post_position, "New post should appear in response"
    assert_not_nil old_post_position, "Old post should appear in response"
    assert new_post_position < old_post_position, "Newer post should appear before older post"
  end

  test "pending returns posts in newest_first order" do
    # Make posts pending review
    @old_post.update!(generation_status: "generated")
    @new_post.update!(generation_status: "generated")

    get pending_admin_posts_path

    assert_response :success

    new_post_position = response.body.index(@new_post.title)
    old_post_position = response.body.index(@old_post.title)

    assert_not_nil new_post_position, "New post should appear in response"
    assert_not_nil old_post_position, "Old post should appear in response"
    assert new_post_position < old_post_position, "Newer post should appear before older post"
  end

  test "pending filters by tier param" do
    @old_post.update!(generation_status: "generated", generation_tier: "lfg")
    @new_post.update!(generation_status: "generated", generation_tier: "quick")

    get pending_admin_posts_path(tier: "lfg")
    assert_response :success
    assert_match @old_post.title, response.body
    assert_no_match @new_post.title, response.body
  end

  test "pending filters by x_account_id param" do
    x_account = x_accounts(:garrytan)
    x_post = XPost.create!(
      tweet_id: "ctrl_filter_test_#{SecureRandom.hex(4)}",
      x_account: x_account,
      text: "test tweet",
      author_username: x_account.username,
      tweeted_at: 1.day.ago,
      processing_step: :complete
    )
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{x_post.tweet_id}",
      source_type: :tweet,
      x_post: x_post,
      crawl_status: :crawl_complete
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single, completeness_status: :bundle_complete, post_worthy: true)
    @old_post.update!(generation_status: "generated", content_bundle: bundle)
    @new_post.update!(generation_status: "generated")

    get pending_admin_posts_path(x_account_id: x_account.id)
    assert_response :success
    assert_match @old_post.title, response.body
    assert_no_match @new_post.title, response.body
  end

  test "pending filters by bookmarked param" do
    @old_post.update!(generation_status: "generated")
    @new_post.update!(generation_status: "generated")
    PostNote.create!(post: @old_post, author: @admin, body: "review this")

    get pending_admin_posts_path(bookmarked: "1")
    assert_response :success
    assert_match @old_post.title, response.body
    assert_no_match @new_post.title, response.body
  end

  test "pending bookmarked filter shows other users bookmarks" do
    @old_post.update!(generation_status: "generated")
    @new_post.update!(generation_status: "generated")
    other_admin = users(:garry_tan)
    PostNote.create!(post: @old_post, author: other_admin, body: "Garry bookmarked this")

    get pending_admin_posts_path(bookmarked: "1")
    assert_response :success
    assert_match @old_post.title, response.body
    assert_no_match @new_post.title, response.body
  end

  test "pending combines tier and bookmarked filters" do
    @old_post.update!(generation_status: "generated", generation_tier: "mega")
    @new_post.update!(generation_status: "generated", generation_tier: "mega")
    PostNote.create!(post: @old_post, author: @admin, body: "important")

    get pending_admin_posts_path(tier: "mega", bookmarked: "1")
    assert_response :success
    assert_match @old_post.title, response.body
    assert_no_match @new_post.title, response.body
  end

  test "pending ignores invalid tier param" do
    @old_post.update!(generation_status: "generated")
    @new_post.update!(generation_status: "generated")

    get pending_admin_posts_path(tier: "invalid")
    assert_response :success
    assert_match @old_post.title, response.body
    assert_match @new_post.title, response.body
  end

  test "pending includes tier counts in data attributes" do
    @old_post.update!(generation_status: "generated", generation_tier: "lfg")
    @new_post.update!(generation_status: "generated", generation_tier: "quick")

    get pending_admin_posts_path
    assert_response :success
    assert_match 'data-tier-counts=', response.body
    assert_match 'data-bookmarked-count=', response.body
  end

  # Permaslug and CRUD tests
  test "show finds post by ID" do
    get admin_post_path(@new_post.id)

    assert_response :success
    assert_match @new_post.title, response.body
  end

  test "show finds post by slug" do
    get admin_post_path(@new_post.slug)

    assert_response :success
    assert_match @new_post.title, response.body
  end

  test "show finds post by old permaslug" do
    post = Post.create!(
      title: "Post With Permaslug",
      status: "draft",
      visibility: "public",
      author: @admin
    )
    old_slug = post.slug  # Callback created this

    # Change slug
    post.update_slug!("new-admin-slug-#{SecureRandom.hex(4)}")

    # Access by old slug should still work
    get admin_post_path(old_slug)
    assert_response :success
    assert_match post.title, response.body
  end

  test "edit finds post by permaslug" do
    post = Post.create!(
      title: "Edit Test Post",
      status: "draft",
      visibility: "public",
      author: @admin
    )
    old_slug = post.slug  # Callback created this
    post.update_slug!("edit-new-#{SecureRandom.hex(4)}")

    get edit_admin_post_path(old_slug)
    assert_response :success
  end

  # View rendering smoke test - ensures all partials render without errors
  test "edit renders content debug partial with bundle" do
    post_with_bundle = create_post_with_bundle("Content Debug Test")

    get edit_admin_post_path(post_with_bundle)

    assert_response :success
    # The partial should render without error (tests _copyable_textarea.html.erb)
    assert_match "Content Debug Test", response.body
  end

  test "edit renders research briefing tab when briefing present" do
    post_with_bundle = create_post_with_bundle("Research Briefing Test")
    post_with_bundle.update!(research_briefing: {
      "topic_summary" => "SF shows signs of recovery.",
      "sections" => [{
        "title" => "Crime & Safety",
        "summary" => "Crime is down across the board.",
        "items" => [{
          "type" => "statistic",
          "content" => "Car break-ins at 22-year low",
          "source_url" => "https://sfchronicle.com/crime",
          "source_label" => "SF Chronicle"
        }],
        "media" => [],
        "sources" => [{ "url" => "https://sfchronicle.com/crime", "domain" => "sfchronicle.com" }]
      }],
      "key_figures" => [{
        "name" => "Daniel Lurie",
        "role" => "Mayor",
        "key_facts" => ["73% approval"],
        "key_quotes" => [],
        "source_urls" => ["https://sfstandard.com"]
      }],
      "open_questions" => [{ "question" => "Will AI sustain recovery?", "context" => "Vacancies remain high." }],
      "narrative_threads" => [{ "angle" => "Pragmatism vs Left", "supporting_evidence" => ["test"], "potential_strength" => "strong" }]
    })

    get edit_admin_post_path(post_with_bundle, tab: "research")

    assert_response :success
    assert_match "SF shows signs of recovery", response.body
    assert_match "Crime &amp; Safety", response.body
    assert_match "Car break-ins at 22-year low", response.body
    assert_match "Daniel Lurie", response.body
    assert_match "Will AI sustain recovery?", response.body
    assert_match "Pragmatism vs Left", response.body
  end

  test "edit renders markdown links in research briefing blockquotes" do
    post_with_bundle = create_post_with_bundle("Blockquote Links Test")
    post_with_bundle.update!(research_briefing: {
      "topic_summary" => "Homelessness trends.",
      "sections" => [{
        "title" => "Housing",
        "summary" => "Homelessness increased.",
        "items" => [{
          "type" => "quote",
          "content" => "\"Families [increased 39%](https://example.com/article) last year.\"",
          "speaker" => "Jane Doe",
          "source_url" => "https://example.com/article",
          "source_label" => "Example News"
        }],
        "media" => [],
        "sources" => [{ "url" => "https://example.com/article", "domain" => "example.com" }]
      }],
      "key_figures" => [{
        "name" => "Jane Doe",
        "role" => "Analyst",
        "key_facts" => ["Tracks homelessness"],
        "key_quotes" => ["\"The [count rose sharply](https://example.com/stats) this year.\""],
        "source_urls" => ["https://example.com/stats"]
      }],
      "open_questions" => [],
      "narrative_threads" => []
    })

    get edit_admin_post_path(post_with_bundle, tab: "research")

    assert_response :success
    # Markdown links in quote items should render as clickable anchor tags
    assert_select "blockquote.briefing-blockquote a[href='https://example.com/article']", text: /increased 39%/
    # Markdown links in key figure quotes should render as clickable anchor tags
    assert_select "blockquote.briefing-blockquote--sm a[href='https://example.com/stats']", text: /count rose sharply/
  end

  test "edit renders research tab as disabled when no briefing" do
    post_with_bundle = create_post_with_bundle("No Briefing Test")

    get edit_admin_post_path(post_with_bundle)

    assert_response :success
    # Tab should be present but disabled
    assert_match "Research", response.body
    assert_match "tab--disabled", response.body
  end

  test "edit renders empty state for research tab when briefing is nil" do
    post_with_bundle = create_post_with_bundle("Empty Briefing Test")

    get edit_admin_post_path(post_with_bundle, tab: "research")

    assert_response :success
    assert_match "No research briefing available", response.body
  end

  test "edit renders web search results section in AI Logs when tool_log has search_web entries" do
    post_with_bundle = create_post_with_bundle("Web Search Test")
    post_with_bundle.update!(research_context: {
      "research_prompt" => "test prompt",
      "research_response" => "test response",
      "tool_log" => [
        { "tool" => "search_knowledge", "input" => { "query" => "housing" }, "output" => "Found 3 results" },
        { "tool" => "search_web", "input" => { "query" => "SB 423 housing" }, "output" => "Found 2 web results",
          "duration_ms" => 450,
          "raw_results" => [
            { "title" => "SB 423 Passes Senate", "url" => "https://example.com/sb423", "content" => "The bill passed with bipartisan support." },
            { "title" => "Housing Reform Update", "url" => "https://example.com/housing", "content" => "New zoning changes approved." }
          ] }
      ]
    })

    get edit_admin_post_path(post_with_bundle)

    assert_response :success
    assert_match "Web Search Results", response.body
    assert_match "SB 423 housing", response.body
    assert_match "SB 423 Passes Senate", response.body
    assert_match "Housing Reform Update", response.body
    assert_match "example.com/sb423", response.body
  end

  test "update changes post content" do
    patch admin_post_path(@new_post), params: {
      post: { title: "Updated Title" }
    }

    @new_post.reload
    assert_redirected_to edit_admin_post_path(@new_post)
    assert_equal "Updated Title", @new_post.title
    assert_equal "updated-title", @new_post.slug
  end

  test "update ignores slug parameter (legacy form field)" do
    # Slug is now managed via Permaslugs, not a Post attribute
    # Old forms might still submit slug param - it should be ignored, not error
    original_slug = @new_post.slug

    patch admin_post_path(@new_post), params: {
      post: { title: @new_post.title, slug: "some-custom-slug" }
    }

    assert_redirected_to edit_admin_post_path(@new_post)
    @new_post.reload
    # Slug should NOT have changed (slug param is not permitted)
    assert_equal original_slug, @new_post.slug
  end

  test "approve publishes post" do
    patch approve_admin_post_path(@new_post)

    assert_redirected_to pending_admin_posts_path
    @new_post.reload
    assert @new_post.published?
    assert_not_nil @new_post.published_at
  end

  test "approve returns turbo_stream that removes row" do
    patch approve_admin_post_path(@new_post), as: :turbo_stream

    assert_response :success
    assert_match "turbo-stream", response.body
    assert_match "remove", response.body
    assert_match "post_row_#{@new_post.id}", response.body
    @new_post.reload
    assert @new_post.published?
  end

  test "reject sets post status to rejected" do
    patch reject_admin_post_path(@new_post)

    assert_redirected_to pending_admin_posts_path
    @new_post.reload
    assert_equal "rejected", @new_post.status
  end

  test "reject returns turbo_stream that removes row" do
    patch reject_admin_post_path(@new_post), as: :turbo_stream

    assert_response :success
    assert_match "turbo-stream", response.body
    assert_match "remove", response.body
    assert_match "post_row_#{@new_post.id}", response.body
    @new_post.reload
    assert_equal "rejected", @new_post.status
  end

  test "archive sets published post status to archived" do
    @new_post.update!(status: "published", published_at: Time.current)

    patch archive_admin_post_path(@new_post)

    assert_redirected_to admin_posts_path
    @new_post.reload
    assert_equal "archived", @new_post.status
  end

  test "archive returns turbo_stream that removes row" do
    @new_post.update!(status: "published", published_at: Time.current)

    patch archive_admin_post_path(@new_post), as: :turbo_stream

    assert_response :success
    assert_match "turbo-stream", response.body
    assert_match "remove", response.body
    @new_post.reload
    assert_equal "archived", @new_post.status
  end

  test "unreject moves rejected post back to draft" do
    @new_post.update!(status: "rejected")

    patch unreject_admin_post_path(@new_post)

    assert_redirected_to rejected_admin_posts_path
    @new_post.reload
    assert_equal "draft", @new_post.status
  end

  test "unreject returns turbo_stream that removes row" do
    @new_post.update!(status: "rejected")

    patch unreject_admin_post_path(@new_post), as: :turbo_stream

    assert_response :success
    assert_match "turbo-stream", response.body
    assert_match "remove", response.body
    @new_post.reload
    assert_equal "draft", @new_post.status
  end

  test "archived collection shows archived posts" do
    @old_post.update!(status: "archived")

    get archived_admin_posts_path

    assert_response :success
    assert_match @old_post.title, response.body
    assert_no_match @new_post.title, response.body
  end

  test "rejected collection shows rejected posts" do
    @old_post.update!(status: "rejected")

    get rejected_admin_posts_path

    assert_response :success
    assert_match @old_post.title, response.body
    assert_no_match @new_post.title, response.body
  end

  # ─────────────────────────────────────────────────────────
  # generating_failed collection tests
  # ─────────────────────────────────────────────────────────

  test "generating_failed collection shows only generating and failed posts" do
    failed_post = Post.create!(
      title: "Failed Post",
      status: "draft",
      visibility: "public",
      author: @admin,
      generation_status: "failed"
    )
    generating_post = Post.create!(
      title: "Generating Post",
      status: "draft",
      visibility: "public",
      author: @admin,
      generation_status: "generating"
    )
    step_2_post = Post.create!(
      title: "Step 2 Post",
      status: "draft",
      visibility: "public",
      author: @admin,
      generation_status: "step_2_discovery"
    )
    generated_post = Post.create!(
      title: "Generated Post",
      status: "draft",
      visibility: "public",
      author: @admin,
      generation_status: "generated"
    )

    get generating_failed_admin_posts_path

    assert_response :success
    assert_match failed_post.title, response.body
    assert_match generating_post.title, response.body
    assert_match step_2_post.title, response.body
    assert_no_match generated_post.title, response.body
  end

  test "generating_failed includes error data for failed posts" do
    failed_post = Post.create!(
      title: "Failed With Error",
      status: "draft",
      visibility: "public",
      author: @admin,
      generation_status: "failed"
    )
    run = ProcessingRun.create!(
      post: failed_post,
      job_type: "PostReingestJob",
      job_id: SecureRandom.uuid,
      status: "failed",
      error_class: "PostGenerationService::GenerationError",
      error_message: "LLM returned invalid JSON",
      started_at: 5.minutes.ago,
      completed_at: Time.current
    )

    get generating_failed_admin_posts_path

    assert_response :success
    # Error data should be in the React JSON
    assert_match "PostGenerationService::GenerationError", response.body
    assert_match "LLM returned invalid JSON", response.body
  end

  test "edit eager-loads processing run outcomes" do
    post_with_bundle = create_post_with_bundle("Edit Outcomes Test")
    run = ProcessingRun.create!(
      post: post_with_bundle,
      job_type: "PostReingestJob",
      job_id: SecureRandom.uuid,
      status: "failed",
      error_class: "Timeout::Error",
      error_message: "execution expired",
      started_at: 5.minutes.ago,
      completed_at: Time.current
    )
    run.outcomes.create!(
      operation_type: "crawl",
      outcome: "timeout",
      error_class: "Timeout::Error",
      error_message: "execution expired",
      started_at: 5.minutes.ago,
      completed_at: Time.current
    )

    get edit_admin_post_path(post_with_bundle)

    assert_response :success
    # Outcome error should appear in the Content Debug tab
    assert_match "timeout", response.body
    assert_match "crawl", response.body
  end

  test "generating_failed requires admin" do
    sign_out_and_sign_in_as(users(:verified_user))

    get generating_failed_admin_posts_path

    assert_response :redirect
  end

  test "generating_failed clears stale auto-gen post without async_job_started_at" do
    stale_post = Post.create!(
      title: "Stale Auto-Gen Post",
      status: "draft",
      author: @admin,
      generation_status: "phase_1_research",
      structured_content: {}
    )
    stale_post.update_columns(updated_at: 1.hour.ago)

    get generating_failed_admin_posts_path

    assert_response :success
    stale_post.reload
    assert_equal "failed", stale_post.generation_status
  end

  test "generating_failed does not clear recent auto-gen post" do
    recent_post = Post.create!(
      title: "Recent Auto-Gen Post",
      status: "draft",
      author: @admin,
      generation_status: "phase_1_research",
      structured_content: {}
    )
    # updated_at is now (recent) — should not be cleared

    get generating_failed_admin_posts_path

    assert_response :success
    recent_post.reload
    assert_equal "phase_1_research", recent_post.generation_status
  end

  test "generating_failed does not clear post with async_job_started_at" do
    admin_post = Post.create!(
      title: "Admin-Triggered Post",
      status: "draft",
      author: @admin,
      generation_status: "phase_1_research",
      structured_content: {},
      async_job_type: "reingesting",
      async_job_started_at: 10.minutes.ago
    )
    admin_post.update_columns(updated_at: 1.hour.ago)

    get generating_failed_admin_posts_path

    assert_response :success
    admin_post.reload
    # The primary clear_stale_generation! handles this via async_job_started_at;
    # the fallback should NOT fire because async_job_started_at is present
    assert_equal "phase_1_research", admin_post.generation_status
  end

  test "generating_failed atomic WHERE prevents race with completing job" do
    # Post is in phase_1_research but a job just completed and set it to generated
    # before the update_all runs. The atomic WHERE should prevent overwriting.
    post = Post.create!(
      title: "Racing Post",
      status: "draft",
      author: @admin,
      generation_status: "phase_1_research",
      structured_content: {}
    )
    post.update_columns(updated_at: 1.hour.ago)

    # Simulate the job completing between the if-check and the update_all
    # by updating the post right after creation but before the page loads
    post.update_columns(generation_status: "generated")

    get generating_failed_admin_posts_path

    assert_response :success
    post.reload
    # Should still be "generated" — the atomic WHERE won't match "generated"
    assert_equal "generated", post.generation_status
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def sign_out_and_sign_in_as(user)
    delete session_path
    sign_in_as(user)
  end

  def create_post_with_bundle(title, generation_status: "generated")
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => SecureRandom.hex(8) }
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    Post.create!(
      title: title,
      status: "draft",
      visibility: "public",
      author: @admin,
      content_bundle: bundle,
      generation_status: generation_status
    )
  end
end
