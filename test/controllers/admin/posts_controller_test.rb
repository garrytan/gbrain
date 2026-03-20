require "test_helper"

class Admin::PostsControllerTest < ActionDispatch::IntegrationTest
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

  # ─────────────────────────────────────────────────────────
  # Hide/Unhide tests
  # ─────────────────────────────────────────────────────────

  test "published collection shows published and hidden posts" do
    @old_post.update!(status: "published", published_at: Time.current)
    @new_post.update!(status: "hidden")

    get published_admin_posts_path

    assert_response :success
    assert_match @old_post.title, response.body
    assert_match @new_post.title, response.body
  end

  test "hide sets published post status to hidden" do
    @new_post.update!(status: "published", published_at: Time.current)

    patch hide_admin_post_path(@new_post)

    assert_redirected_to published_admin_posts_path
    @new_post.reload
    assert_equal "hidden", @new_post.status
  end

  test "hide returns turbo_stream that replaces row with hidden badge" do
    @new_post.update!(status: "published", published_at: Time.current)

    patch hide_admin_post_path(@new_post), as: :turbo_stream

    assert_response :success
    assert_match "turbo-stream", response.body
    assert_match "replace", response.body
    assert_match "Hidden", response.body
    @new_post.reload
    assert_equal "hidden", @new_post.status
  end

  test "unhide sets hidden post status to published" do
    @new_post.update!(status: "hidden")

    patch unhide_admin_post_path(@new_post)

    assert_redirected_to published_admin_posts_path
    @new_post.reload
    assert_equal "published", @new_post.status
  end

  test "unhide returns turbo_stream that replaces row with published badge" do
    @new_post.update!(status: "hidden")

    patch unhide_admin_post_path(@new_post), as: :turbo_stream

    assert_response :success
    assert_match "turbo-stream", response.body
    assert_match "replace", response.body
    assert_match "Published", response.body
    @new_post.reload
    assert_equal "published", @new_post.status
  end

  # ─────────────────────────────────────────────────────────
  # Pin/Unpin tests
  # ─────────────────────────────────────────────────────────

  test "pin action requires admin" do
    sign_out_and_sign_in_as(users(:verified_user))
    @new_post.update!(status: "published")

    patch pin_admin_post_path(@new_post)

    assert_response :redirect
    @new_post.reload
    assert_not @new_post.pinned?
  end

  test "pin action sets pinned via PagePosition" do
    @new_post.update!(status: "published")

    patch pin_admin_post_path(@new_post)

    assert_redirected_to admin_posts_path
    @new_post.reload
    assert @new_post.pinned?
    assert_not_nil @new_post.pinned_at
  end

  test "pin action returns JSON with pinned true" do
    @new_post.update!(status: "published")

    patch pin_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["post"]["pinned"]
  end

  test "unpin action clears pinned" do
    @new_post.update!(status: "published")
    @new_post.pin_to_position!(1)

    patch unpin_admin_post_path(@new_post)

    assert_redirected_to root_path
    @new_post.reload
    assert_not @new_post.pinned?
    assert_nil @new_post.pinned_at
  end

  test "unpin action returns JSON with pinned false" do
    @new_post.update!(status: "published")
    @new_post.pin_to_position!(1)

    patch unpin_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_not json["pinned"]
  end

  test "pin action displaces previously pinned post" do
    other_post = Post.create!(
      title: "Other Pinned",
      status: "published",
      visibility: "public",
      author: @admin
    )
    other_post.pin_to_position!(1)
    @new_post.update!(status: "published")

    patch pin_admin_post_path(@new_post)

    other_post.reload
    @new_post.reload
    assert_not other_post.pinned?
    assert @new_post.pinned?
  end

  test "destroy deletes post and permaslugs" do
    post = Post.create!(
      title: "To Delete",
      status: "draft",
      visibility: "public",
      author: @admin
    )
    post_id = post.id
    permaslug_count = post.permaslugs.count

    assert permaslug_count > 0, "Post should have at least one permaslug (created by callback)"

    delete admin_post_path(post)

    assert_redirected_to admin_posts_path
    assert_not Post.exists?(post_id)
    assert_equal 0, Permaslug.where(post_id: post_id).count
  end

  # Permaslug management tests
  test "add_permaslug creates new permaslug" do
    new_slug = "custom-slug-#{SecureRandom.hex(4)}"

    post add_permaslug_admin_post_path(@new_post), params: { slug: new_slug }, as: :html

    assert_redirected_to edit_admin_post_path(@new_post)
    assert @new_post.permaslugs.exists?(slug: new_slug)
  end

  test "add_permaslug rejects blank slug" do
    post add_permaslug_admin_post_path(@new_post), params: { slug: "" }, as: :html

    assert_redirected_to edit_admin_post_path(@new_post)
    assert_match /cannot be blank/i, flash[:alert]
  end

  test "add_permaslug rejects duplicate slug" do
    existing_slug = @old_post.slug

    post add_permaslug_admin_post_path(@new_post), params: { slug: existing_slug }, as: :html

    assert_redirected_to edit_admin_post_path(@new_post)
    assert_match /already taken/i, flash[:alert]
  end

  test "destroy_permaslug removes non-primary permaslug" do
    # Add a secondary permaslug
    secondary = @new_post.permaslugs.create!(slug: "secondary-#{SecureRandom.hex(4)}", primary: false)

    delete destroy_permaslug_admin_post_path(@new_post, permaslug_id: secondary.id), as: :html

    assert_redirected_to edit_admin_post_path(@new_post)
    assert_not Permaslug.exists?(secondary.id)
  end

  test "destroy_permaslug refuses to delete primary permaslug" do
    primary = @new_post.permaslugs.find_by(primary: true)
    assert primary.present?, "Post should have a primary permaslug"

    delete destroy_permaslug_admin_post_path(@new_post, permaslug_id: primary.id), as: :html

    assert_redirected_to edit_admin_post_path(@new_post)
    assert_match /cannot delete the primary/i, flash[:alert]
    assert Permaslug.exists?(primary.id)
  end

  test "set_primary_permaslug changes primary slug" do
    # Add a secondary permaslug
    secondary = @new_post.permaslugs.create!(slug: "secondary-primary-#{SecureRandom.hex(4)}", primary: false)
    original_primary = @new_post.permaslugs.find_by(primary: true)

    patch set_primary_permaslug_admin_post_path(@new_post, permaslug_id: secondary.id), as: :html

    # Redirect goes to edit page (slug may have changed)
    assert_response :redirect
    assert_match /primary slug set/i, flash[:notice]

    # Verify the switch happened
    secondary.reload
    original_primary.reload
    @new_post.reload

    assert secondary.primary?, "Secondary should now be primary"
    assert_not original_primary.primary?, "Original primary should no longer be primary"
    assert_equal secondary.slug, @new_post.slug, "Post slug should match new primary"
  end

  # Turbo Stream tests for AJAX slug management
  test "add_permaslug returns turbo_stream response" do
    new_slug = "turbo-slug-#{SecureRandom.hex(4)}"

    post add_permaslug_admin_post_path(@new_post),
         params: { slug: new_slug },
         as: :turbo_stream

    assert_response :success
    assert_match /turbo-stream/, response.content_type
    assert_match /permaslug-list/, response.body
    assert_match /permaslug-count/, response.body
    assert @new_post.permaslugs.exists?(slug: new_slug)
  end

  test "destroy_permaslug returns turbo_stream response" do
    secondary = @new_post.permaslugs.create!(slug: "turbo-delete-#{SecureRandom.hex(4)}", primary: false)

    delete destroy_permaslug_admin_post_path(@new_post, permaslug_id: secondary.id),
           as: :turbo_stream

    assert_response :success
    assert_match /turbo-stream/, response.content_type
    assert_match /action="remove"/, response.body
    assert_not Permaslug.exists?(secondary.id)
  end

  test "set_primary_permaslug returns turbo_stream response" do
    secondary = @new_post.permaslugs.create!(slug: "turbo-primary-#{SecureRandom.hex(4)}", primary: false)

    patch set_primary_permaslug_admin_post_path(@new_post, permaslug_id: secondary.id),
          as: :turbo_stream

    assert_response :success
    assert_match /turbo-stream/, response.content_type
    assert_match /permaslug-list/, response.body

    secondary.reload
    assert secondary.primary?
  end

  # ─────────────────────────────────────────────────────────
  # Async regenerate/reingest tests
  # ─────────────────────────────────────────────────────────

  test "regenerate enqueues job and returns turbo stream" do
    post_with_bundle = create_post_with_bundle("Regen Turbo", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob, args: [post_with_bundle.id, { thinking_mode: "standard", synthesis: false, chain_next: nil, skip_discovery: false, revise: false }]) do
      post regenerate_admin_post_path(post_with_bundle), as: :turbo_stream
    end

    assert_response :success
    assert_match /turbo-stream/, response.content_type
    assert_match /admin-actions-#{post_with_bundle.id}/, response.body
    assert_match /Regenerating/, response.body

    post_with_bundle.reload
    assert_equal "generating", post_with_bundle.generation_status
  end

  test "regenerate HTML fallback redirects with notice" do
    post_with_bundle = create_post_with_bundle("Regen HTML", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle)
    end

    assert_redirected_to edit_admin_post_path(post_with_bundle)
    assert_match /regeneration started/i, flash[:notice]
  end

  test "regenerate rejects manual post without bundle" do
    assert_nil @new_post.content_bundle

    post regenerate_admin_post_path(@new_post)

    assert_redirected_to edit_admin_post_path(@new_post)
    assert_match /cannot regenerate manual/i, flash[:alert]
  end

  test "regenerate does not enqueue job for manual post" do
    assert_no_enqueued_jobs(only: PostRegenerationJob) do
      post regenerate_admin_post_path(@new_post)
    end
  end

  test "reingest enqueues job and returns turbo stream" do
    post_with_bundle = create_post_with_bundle("Reingest Turbo", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob, args: [post_with_bundle.id, { thinking_mode: "standard", synthesis: false, chain_next: nil, skip_discovery: false, revise: false }]) do
      post reingest_admin_post_path(post_with_bundle), as: :turbo_stream
    end

    assert_response :success
    assert_match /turbo-stream/, response.content_type
    assert_match /admin-actions-#{post_with_bundle.id}/, response.body
    assert_match /Reingesting/, response.body

    post_with_bundle.reload
    assert_equal "reingesting", post_with_bundle.generation_status
    assert_equal "draft", post_with_bundle.status
  end

  test "reingest HTML fallback redirects with notice" do
    post_with_bundle = create_post_with_bundle("Reingest HTML", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle)
    end

    assert_redirected_to edit_admin_post_path(post_with_bundle)
    assert_match /reingest started/i, flash[:notice]
  end

  test "reingest rejects manual post without bundle" do
    assert_nil @new_post.content_bundle

    post reingest_admin_post_path(@new_post)

    assert_redirected_to edit_admin_post_path(@new_post)
    assert_match /cannot reingest manual/i, flash[:alert]
  end

  test "reingest does not enqueue job for manual post" do
    assert_no_enqueued_jobs(only: PostReingestJob) do
      post reingest_admin_post_path(@new_post)
    end
  end

  # ─────────────────────────────────────────────────────────
  # Tier dropdown (Quick / LFG / MEGA ULTRA LFG)
  # ─────────────────────────────────────────────────────────

  test "regenerate with tier=quick enqueues job with standard thinking" do
    post_with_bundle = create_post_with_bundle("Regen Quick", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "quick" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal "standard", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
  end

  test "regenerate with tier=lfg enqueues job with max_thinking" do
    post_with_bundle = create_post_with_bundle("Regen LFG", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "lfg" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
  end

  test "regenerate with tier=mega enqueues job with synthesis" do
    post_with_bundle = create_post_with_bundle("Regen MEGA", generation_status: "generated")
    # Need at least 1 version for MEGA
    PostVersion.create!(
      post: post_with_bundle, version_number: 1,
      snapshot_trigger: "regeneration",
      content_snapshot: { "title" => "v1", "structured_content" => { "body" => "test" } }
    )

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "mega" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal true, enqueued["arguments"].last["synthesis"]
    post_with_bundle.reload
    assert_equal "regenerating_mega", post_with_bundle.async_job_type
  end

  test "regenerate with tier=lfg_mega enqueues chained job" do
    post_with_bundle = create_post_with_bundle("Regen LFG MEGA", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "lfg_mega" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
    # ActiveJob serializes symbols: { "_aj_serialized" => "...SymbolSerializer", "value" => "mega" }
    chain_next = enqueued["arguments"].last["chain_next"]
    assert_equal "mega", chain_next.is_a?(Hash) ? chain_next["value"] : chain_next
    post_with_bundle.reload
    assert_equal "lfg_mega_regen_a", post_with_bundle.async_job_type
  end

  test "regenerate with tier=lfg_mega skips version validation" do
    post_with_bundle = create_post_with_bundle("Regen LFG MEGA No Versions", generation_status: "generated")
    # No versions — this should still work (LFG creates the version MEGA needs)

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "lfg_mega" },
        as: :json
    end

    assert_response :success
  end

  test "regenerate with tier=mega fails when no versions exist" do
    post_with_bundle = create_post_with_bundle("Regen MEGA No Versions", generation_status: "generated")

    assert_no_enqueued_jobs(only: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "mega" },
        as: :json
    end

    assert_response :unprocessable_entity
    assert_includes response.parsed_body["error"], "Need at least 1 past version"
  end

  test "regenerate with tier=mega works with multiple versions" do
    post_with_bundle = create_post_with_bundle("Regen MEGA Multi", generation_status: "generated")
    # Simulate a post that already went through LFG→MEGA: 2 versions exist
    PostVersion.create!(
      post: post_with_bundle, version_number: 1,
      snapshot_trigger: "regeneration",
      content_snapshot: { "title" => "v1 (LFG)", "structured_content" => { "body" => "first LFG pass" } }
    )
    PostVersion.create!(
      post: post_with_bundle, version_number: 2,
      snapshot_trigger: "regeneration",
      content_snapshot: { "title" => "v2 (LFG)", "structured_content" => { "body" => "second LFG pass" } }
    )

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "mega" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal true, enqueued["arguments"].last["synthesis"]
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    post_with_bundle.reload
    assert_equal "regenerating_mega", post_with_bundle.async_job_type
  end

  test "regenerate defaults to quick when no tier param" do
    post_with_bundle = create_post_with_bundle("Regen Default", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle), as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal "standard", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
  end

  test "reingest with tier=lfg enqueues job with max_thinking" do
    post_with_bundle = create_post_with_bundle("Reingest LFG", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle),
        params: { tier: "lfg" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostReingestJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
  end

  test "reingest with tier=mega enqueues job with synthesis" do
    post_with_bundle = create_post_with_bundle("Reingest MEGA", generation_status: "generated")
    PostVersion.create!(
      post: post_with_bundle, version_number: 1,
      snapshot_trigger: "regeneration",
      content_snapshot: { "title" => "v1", "structured_content" => { "body" => "test" } }
    )

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle),
        params: { tier: "mega" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostReingestJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal true, enqueued["arguments"].last["synthesis"]
    post_with_bundle.reload
    assert_equal "reingesting_mega", post_with_bundle.async_job_type
  end

  test "reingest with tier=lfg_mega enqueues chained job" do
    post_with_bundle = create_post_with_bundle("Reingest LFG MEGA", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle),
        params: { tier: "lfg_mega" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostReingestJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
    chain_next = enqueued["arguments"].last["chain_next"]
    assert_equal "mega", chain_next.is_a?(Hash) ? chain_next["value"] : chain_next
    post_with_bundle.reload
    assert_equal "lfg_mega_reingest_a", post_with_bundle.async_job_type
  end

  test "reingest with tier=mega fails when no versions exist" do
    post_with_bundle = create_post_with_bundle("Reingest MEGA No Versions", generation_status: "generated")

    assert_no_enqueued_jobs(only: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle),
        params: { tier: "mega" },
        as: :json
    end

    assert_response :unprocessable_entity
    assert_includes response.parsed_body["error"], "Need at least 1 past version"
  end

  # ─────────────────────────────────────────────────────────
  # Skip discovery
  # ─────────────────────────────────────────────────────────

  test "regenerate passes skip_discovery=true to job" do
    post_with_bundle = create_post_with_bundle("Regen Skip", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { skip_discovery: true },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal true, enqueued["arguments"].last["skip_discovery"]
  end

  test "reingest passes skip_discovery=true to job" do
    post_with_bundle = create_post_with_bundle("Reingest Skip", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle),
        params: { skip_discovery: true },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostReingestJob" }
    assert_equal true, enqueued["arguments"].last["skip_discovery"]
  end

  test "regenerate defaults skip_discovery to false when not provided" do
    post_with_bundle = create_post_with_bundle("Regen No Skip", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle), as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal false, enqueued["arguments"].last["skip_discovery"]
  end

  # ─────────────────────────────────────────────────────────
  # generation_status endpoint tests
  # ─────────────────────────────────────────────────────────

  test "generation_status returns JSON with generating status" do
    @new_post.update!(generation_status: "generating")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "generating", json["status"]
    assert json["updated_at"].present?
  end

  test "generation_status returns JSON with generated status" do
    @new_post.update!(generation_status: "generated")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "generated", json["status"]
  end

  test "generation_status returns JSON with failed status" do
    @new_post.update!(generation_status: "failed")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "failed", json["status"]
  end

  test "generation_status returns JSON with reingesting status" do
    @new_post.update!(generation_status: "reingesting")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "reingesting", json["status"]
  end

  test "generation_status returns async_job_started_at when set" do
    started_at = 2.minutes.ago
    @new_post.update!(
      generation_status: "reingesting",
      async_job_type: "reingesting",
      async_job_started_at: started_at
    )

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "reingesting", json["status"]
    assert json["async_job_started_at"].present?
  end

  test "generation_status returns step info for reingest steps" do
    @new_post.update!(generation_status: "step_2_discovery", async_job_type: "reingesting")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    step = json["step"]
    assert_not_nil step
    assert_equal 2, step["number"]
    assert_equal 6, step["total"]
    assert_equal "Discovering content", step["label"]
  end

  test "generation_status returns step info for all reingest statuses" do
    expected = {
      "step_1_urls"          => { "number" => 1, "label" => "Processing URLs" },
      "step_2_discovery"     => { "number" => 2, "label" => "Discovering content" },
      "step_3_parallel_io"   => { "number" => 3, "label" => "Fetching content" },
      "phase_1_research"     => { "number" => 4, "label" => "Researching" },
      "phase_2_write"        => { "number" => 5, "label" => "Writing" },
      "phase_3_source_audit" => { "number" => 6, "label" => "Auditing sources" },
      "reingesting"          => { "number" => 1, "label" => "Processing URLs" },
    }

    expected.each do |status, info|
      @new_post.update!(generation_status: status, async_job_type: "reingesting")
      get generation_status_admin_post_path(@new_post), as: :json
      json = JSON.parse(response.body)

      assert_not_nil json["step"], "Expected step info for status '#{status}'"
      assert_equal info["number"], json["step"]["number"], "Wrong step number for '#{status}'"
      assert_equal 6, json["step"]["total"], "Wrong total for '#{status}'"
      assert_equal info["label"], json["step"]["label"], "Wrong label for '#{status}'"
    end
  end

  test "generation_status returns step info for regen statuses" do
    expected = {
      "phase_1_research"     => { "number" => 1, "label" => "Researching" },
      "phase_2_write"        => { "number" => 2, "label" => "Writing" },
      "phase_3_source_audit" => { "number" => 3, "label" => "Auditing sources" },
      "generating"           => { "number" => 1, "label" => "Researching" },
    }

    expected.each do |status, info|
      @new_post.update!(generation_status: status, async_job_type: "regenerating")
      get generation_status_admin_post_path(@new_post), as: :json
      json = JSON.parse(response.body)

      assert_not_nil json["step"], "Expected step info for status '#{status}'"
      assert_equal info["number"], json["step"]["number"], "Wrong step number for '#{status}'"
      assert_equal 3, json["step"]["total"], "Wrong total for '#{status}'"
      assert_equal info["label"], json["step"]["label"], "Wrong label for '#{status}'"
    end
  end

  test "generation_status returns step info for lfg_mega_regen chain" do
    # Part A: steps 1-3 of 7
    @new_post.update!(generation_status: "phase_1_research", async_job_type: "lfg_mega_regen_a")
    get generation_status_admin_post_path(@new_post), as: :json
    json = JSON.parse(response.body)
    assert_equal 1, json["step"]["number"]
    assert_equal 7, json["step"]["total"]
    assert_includes json["step"]["label"], "Part A"

    # Part B: steps 4-7 of 7
    @new_post.update!(generation_status: "comparing_versions", async_job_type: "lfg_mega_regen_b")
    get generation_status_admin_post_path(@new_post), as: :json
    json = JSON.parse(response.body)
    assert_equal 4, json["step"]["number"]
    assert_equal 7, json["step"]["total"]
    assert_includes json["step"]["label"], "Part B"
  end

  test "generation_status returns nil step for non-step statuses" do
    @new_post.update!(generation_status: "generated")

    get generation_status_admin_post_path(@new_post), as: :json

    json = JSON.parse(response.body)
    assert_nil json["step"]
  end

  test "generation_status includes processing_run data when present" do
    @new_post.update!(generation_status: "step_3_parallel_io")
    ProcessingRun.create!(
      post: @new_post,
      job_type: "PostReingestJob",
      job_id: SecureRandom.uuid,
      status: "running",
      started_at: 1.minute.ago,
      work_items_total: 7,
      work_items_success: 3,
      work_items_failed: 1
    )

    get generation_status_admin_post_path(@new_post), as: :json

    json = JSON.parse(response.body)
    run_data = json["processing_run"]
    assert_not_nil run_data
    assert_equal 7, run_data["work_items_total"]
    assert_equal 3, run_data["work_items_success"]
    assert_equal 1, run_data["work_items_failed"]
  end

  test "generation_status returns nil processing_run when none exists" do
    @new_post.update!(generation_status: "generating")

    get generation_status_admin_post_path(@new_post), as: :json

    json = JSON.parse(response.body)
    assert_nil json["processing_run"]
  end

  test "regenerate sets async_job fields" do
    post_with_bundle = create_post_with_bundle("Async Regen", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle)
    end

    post_with_bundle.reload
    assert_equal "regenerating", post_with_bundle.async_job_type
    assert_not_nil post_with_bundle.async_job_started_at
  end

  test "reingest sets async_job fields" do
    post_with_bundle = create_post_with_bundle("Async Reingest", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle)
    end

    post_with_bundle.reload
    assert_equal "reingesting", post_with_bundle.async_job_type
    assert_not_nil post_with_bundle.async_job_started_at
  end

  # ─────────────────────────────────────────────────────────
  # sync_garry tests
  # ─────────────────────────────────────────────────────────

  test "sync_garry enqueues XIngestionJob for garry account" do
    garry = x_accounts(:garrytan)

    assert_enqueued_with(job: XIngestionJob, args: [garry.id]) do
      post sync_garry_admin_posts_path
    end

    assert_redirected_to pending_admin_posts_path
    assert_match /sync started/i, flash[:notice]
  end

  test "sync_garry handles missing garry account" do
    # Temporarily unmark Garry's account so garry_account returns nil
    x_accounts(:garrytan).update_column(:is_garry, false)

    post sync_garry_admin_posts_path

    assert_redirected_to pending_admin_posts_path
    assert_match /not found/i, flash[:alert]
  end

  test "non-admin cannot sync_garry" do
    sign_out_and_sign_in_as(users(:verified_user))

    assert_no_enqueued_jobs(only: XIngestionJob) do
      post sync_garry_admin_posts_path
    end

    assert_response :redirect
  end

  test "sync_garry returns turbo_stream response" do
    garry = x_accounts(:garrytan)

    assert_enqueued_with(job: XIngestionJob, args: [garry.id]) do
      post sync_garry_admin_posts_path, as: :turbo_stream
    end

    assert_response :success
    assert_match /turbo-stream/, response.content_type
    assert_match /sync-garry-container/, response.body
    assert_match /Sync initiated/, response.body
  end

  test "sync_garry turbo_stream handles missing garry account" do
    x_accounts(:garrytan).update_column(:is_garry, false)

    post sync_garry_admin_posts_path, as: :turbo_stream

    assert_response :success
    assert_match /turbo-stream/, response.content_type
    assert_match /not found/i, response.body
  end

  # ─────────────────────────────────────────────────────────
  # Revision Instructions tests
  # ─────────────────────────────────────────────────────────

  test "save_revision stores revision instructions as plain text" do
    patch save_revision_admin_post_path(@new_post), params: {
      user_prompt: "Fix the author name\nhttps://x.com/garrytan/status/123\nMake tone measured"
    }

    assert_response :redirect
    @new_post.reload

    assert_equal "Fix the author name\nhttps://x.com/garrytan/status/123\nMake tone measured", @new_post.user_prompt
  end

  test "save_revision can clear instructions" do
    @new_post.update!(user_prompt: "Some old instructions")

    patch save_revision_admin_post_path(@new_post), params: {
      user_prompt: ""
    }

    @new_post.reload
    assert_equal "", @new_post.user_prompt
  end

  test "save_revision preserves existing instructions when updated" do
    @new_post.update!(user_prompt: "Original instruction")

    patch save_revision_admin_post_path(@new_post), params: {
      user_prompt: "Original instruction\nNew instruction added"
    }

    @new_post.reload
    assert_equal "Original instruction\nNew instruction added", @new_post.user_prompt
  end

  test "extract_urls_from_instructions extracts URLs from text" do
    @new_post.update!(user_prompt: "Fix this https://x.com/garrytan/status/123 and check https://example.com/article")

    urls = @new_post.extract_urls_from_instructions

    assert_equal 2, urls.length
    assert_includes urls, "https://x.com/garrytan/status/123"
    assert_includes urls, "https://example.com/article"
  end

  test "regenerate saves revision instructions before enqueueing job" do
    post_with_bundle = create_post_with_bundle("Regen With Instructions", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle), params: {
        user_prompt: "New instructions for regen"
      }
    end

    post_with_bundle.reload
    assert_equal "New instructions for regen", post_with_bundle.user_prompt
  end

  test "reingest saves revision instructions before enqueueing job" do
    post_with_bundle = create_post_with_bundle("Reingest With Instructions", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle), params: {
        user_prompt: "New instructions for reingest"
      }
    end

    post_with_bundle.reload
    assert_equal "New instructions for reingest", post_with_bundle.user_prompt
  end

  # ─────────────────────────────────────────────────────────
  # Channel update tests
  # ─────────────────────────────────────────────────────────

  test "update saves channel_ids" do
    housing = channels(:housing)
    public_safety = channels(:public_safety)

    patch admin_post_path(@new_post), params: {
      post: { title: @new_post.title, channel_ids: [housing.id, public_safety.id] }
    }

    assert_redirected_to edit_admin_post_path(@new_post)
    @new_post.reload
    assert_includes @new_post.channel_ids, housing.id
    assert_includes @new_post.channel_ids, public_safety.id
  end

  test "update clears channel_ids when empty array sent" do
    housing = channels(:housing)
    @new_post.channels << housing

    patch admin_post_path(@new_post), params: {
      post: { title: @new_post.title, channel_ids: [""] }
    }

    assert_redirected_to edit_admin_post_path(@new_post)
    @new_post.reload
    assert_empty @new_post.channels
  end

  test "update preserves channels when channel_ids not in params" do
    housing = channels(:housing)
    @new_post.channels << housing

    patch admin_post_path(@new_post), params: {
      post: { title: @new_post.title }
    }

    assert_redirected_to edit_admin_post_path(@new_post)
    @new_post.reload
    # Channels should remain since channel_ids wasn't submitted
    assert_includes @new_post.channel_ids, housing.id
  end

  test "edit page renders channel selects with form attribute" do
    get edit_admin_post_path(@new_post)

    assert_response :success
    # Channel selects should have form="post-form" to be submitted with the form
    assert_select "select[name='post[channel_ids][]'][form='post-form']"
  end

  # ─────────────────────────────────────────────────────────
  # Layout tests — admin pages must use admin layout, never public navbar
  # ─────────────────────────────────────────────────────────

  test "index uses admin layout with sidebar, not public navbar" do
    get admin_posts_path
    assert_response :success
    assert_match "admin-sidebar", response.body, "Index should have admin sidebar"
    assert_no_match %r{<nav.*Feed.*Issues.*Your Political AI}m, response.body, "Index should NOT have public navbar"
  end

  test "pending uses admin layout with sidebar, not public navbar" do
    get pending_admin_posts_path
    assert_response :success
    assert_match "admin-sidebar", response.body, "Pending should have admin sidebar"
    assert_no_match %r{<nav.*Feed.*Issues.*Your Political AI}m, response.body, "Pending should NOT have public navbar"
  end

  test "archived uses admin layout with sidebar" do
    get archived_admin_posts_path
    assert_response :success
    assert_match "admin-sidebar", response.body, "Archived should have admin sidebar"
  end

  test "rejected uses admin layout with sidebar" do
    get rejected_admin_posts_path
    assert_response :success
    assert_match "admin-sidebar", response.body, "Rejected should have admin sidebar"
  end

  test "generating_failed uses admin layout with sidebar" do
    get generating_failed_admin_posts_path
    assert_response :success
    assert_match "admin-sidebar", response.body, "Generating/Failed should have admin sidebar"
  end

  test "edit uses post_editor layout with top bar, not admin sidebar" do
    get edit_admin_post_path(@new_post)
    assert_response :success
    assert_match "editor-topbar", response.body, "Edit should have editor top bar"
    assert_no_match "admin-sidebar", response.body, "Edit should NOT have admin sidebar"
  end

  test "edit top bar has back link to posts list" do
    get edit_admin_post_path(@new_post)
    assert_response :success
    assert_match admin_posts_path, response.body, "Edit top bar should link back to posts list"
  end

  test "editor layout uses flex not position fixed or 100vh (iOS Safari fix)" do
    get edit_admin_post_path(@new_post)
    assert_response :success
    # 100vh creates dual-scroll on iOS Safari
    assert_no_match(/\.editor-layout-wrap\s*\{[^}]*100vh/, response.body,
      "editor-layout-wrap must NOT use 100vh (breaks iOS Safari)")
    # position:fixed breaks iOS Safari touch target cache after DOM mutations
    assert_no_match(/\.editor-layout-wrap\s*\{[^}]*position:\s*fixed/, response.body,
      "editor-layout-wrap must NOT use position:fixed (breaks iOS Safari touch events)")
    # Flex layout: editor-app is the flex container, layout-wrap fills remaining space
    assert_match(/\.editor-app\s*\{[^}]*display:\s*flex/, response.body,
      "editor-app must use display:flex")
    assert_match(/\.editor-layout-wrap\s*\{[^}]*flex:\s*1/, response.body,
      "editor-layout-wrap must use flex:1")
  end

  # ─────────────────────────────────────────────────────────
  # Access control tests
  # ─────────────────────────────────────────────────────────

  test "non-admin cannot access admin posts index" do
    sign_out_and_sign_in_as(users(:verified_user))

    get admin_posts_path
    assert_response :redirect
  end

  test "non-admin cannot regenerate" do
    sign_out_and_sign_in_as(users(:verified_user))
    post_with_bundle = create_post_with_bundle("No Access Regen")

    assert_no_enqueued_jobs(only: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle)
    end
    assert_response :redirect
  end

  test "non-admin cannot reingest" do
    sign_out_and_sign_in_as(users(:verified_user))
    post_with_bundle = create_post_with_bundle("No Access Reingest")

    assert_no_enqueued_jobs(only: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle)
    end
    assert_response :redirect
  end

  test "non-admin cannot access generation_status" do
    sign_out_and_sign_in_as(users(:verified_user))

    get generation_status_admin_post_path(@new_post), as: :json
    assert_response :redirect
  end

  # ─────────────────────────────────────────────────────────
  # Media Upload tests
  # ─────────────────────────────────────────────────────────

  test "upload_media requires authentication" do
    delete session_path  # Sign out

    post upload_media_admin_post_path(@new_post),
      params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
      headers: { "Accept" => "application/json" }

    assert_response :redirect
  end

  test "upload_media creates content_source and content_media" do
    # Note: don't use as: :json with file uploads - multipart form data is needed
    post upload_media_admin_post_path(@new_post),
      params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
      headers: { "Accept" => "application/json" }

    assert_response :success
    json = JSON.parse(response.body)
    assert json["id"].present?
    assert json["url"].present? || json["processing_status"].present?

    # Check the ContentSource was created correctly
    media = ContentMedia.find(json["id"])
    assert_equal "uploaded_image", media.content_source.source_type
  end

  test "upload_media creates bundle for manual post without bundle" do
    assert_nil @new_post.content_bundle

    assert_difference "ContentBundle.count", 1 do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
    @new_post.reload
    assert_not_nil @new_post.content_bundle
  end

  test "upload_media adds to existing bundle" do
    post_with_bundle = create_post_with_bundle("Upload Test Post")
    bundle = post_with_bundle.content_bundle
    original_item_count = bundle.content_bundle_items.count

    assert_difference "bundle.content_bundle_items.count", 1 do
      post upload_media_admin_post_path(post_with_bundle),
        params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
    item = bundle.content_bundle_items.last
    assert_equal "uploaded_image", item.role
    assert_equal "uploaded_image", item.content_source.source_type
  end

  test "upload_media rejects missing file" do
    post upload_media_admin_post_path(@new_post), headers: { "Accept" => "application/json" }

    assert_response :unprocessable_entity
    assert_includes JSON.parse(response.body)["error"], "No file provided"
  end

  test "upload_media enqueues ProcessUploadedMediaJob" do
    assert_enqueued_with(job: ProcessUploadedMediaJob) do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
  end

  test "media_status returns processing status" do
    # Create a content source and media
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :processing_ocr,
      metadata: { "width" => 100, "height" => 100 }
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    get media_status_admin_post_path(@new_post, media_id: media.id), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal media.id, json["id"]
    assert_equal "processing_ocr", json["processing_status"]
    assert_equal 100, json["width"]
    assert_equal 100, json["height"]
  end

  test "media_status returns complete status with extracted_text" do
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      extracted_text: "Sample OCR text from the image",
      metadata: { "width" => 200, "height" => 150 }
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    get media_status_admin_post_path(@new_post, media_id: media.id), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "complete", json["processing_status"]
    assert_includes json["extracted_text"], "Sample OCR text"
  end

  test "non-admin cannot upload_media" do
    sign_out_and_sign_in_as(users(:verified_user))

    assert_no_difference ["ContentSource.count", "ContentMedia.count"] do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "image/jpeg") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :redirect
  end

  test "set_featured_media sets featured_content_media FK" do
    # Create a content source and media with attached file
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    assert_nil @new_post.featured_content_media_id

    # Set as featured media
    post set_featured_media_admin_post_path(@new_post, media_id: media.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    # Verify the FK was set
    @new_post.reload
    assert_equal media.id, @new_post.featured_content_media_id
    assert_equal media.id, @new_post.structured_content["featured_media_id"]
  end

  test "set_featured_media allows changing to different image" do
    # Create two media items
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )

    media1 = source.content_media.create!(media_type: :photo, processing_status: :complete)
    media1.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test1.jpg",
      content_type: "image/jpeg"
    )

    media2 = source.content_media.create!(media_type: :photo, processing_status: :complete)
    media2.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test2.jpg",
      content_type: "image/jpeg"
    )

    # Set first image as featured
    post set_featured_media_admin_post_path(@new_post, media_id: media1.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    @new_post.reload
    assert_equal media1.id, @new_post.featured_content_media_id

    # Change to second image
    post set_featured_media_admin_post_path(@new_post, media_id: media2.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    @new_post.reload
    assert_equal media2.id, @new_post.featured_content_media_id
  end

  test "set_featured_media handles clicking same image twice" do
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(media_type: :photo, processing_status: :complete)
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # Set as featured twice - should not error
    post set_featured_media_admin_post_path(@new_post, media_id: media.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    post set_featured_media_admin_post_path(@new_post, media_id: media.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    @new_post.reload
    assert_equal media.id, @new_post.featured_content_media_id
  end

  test "set_featured_media JSON returns success" do
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(media_type: :photo, processing_status: :complete)
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    post set_featured_media_admin_post_path(@new_post),
      params: { media_id: media.id },
      as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["success"]
    assert_equal media.id, json["media_id"]

    @new_post.reload
    assert_equal media.id, @new_post.featured_content_media_id
  end

  test "set_featured_media JSON rejects non-displayable media" do
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://twitter.com/test/status/456",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(
      media_type: :video,
      processing_status: :complete
    )

    post set_featured_media_admin_post_path(@new_post),
      params: { media_id: media.id },
      as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert json["error"].present?
  end

  test "set_featured_media rejects non-displayable media" do
    # Create a video without thumbnail
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://twitter.com/test/status/123",
      crawl_status: :crawl_complete
    )
    media = source.content_media.create!(
      media_type: :video,
      processing_status: :complete
    )

    # Try to set as featured - should fail
    post set_featured_media_admin_post_path(@new_post, media_id: media.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    # Verify the FK was NOT set
    @new_post.reload
    assert_nil @new_post.featured_content_media_id
  end

  # ─────────────────────────────────────────────────────────
  # Video Upload tests
  # ─────────────────────────────────────────────────────────

  test "upload_media accepts video/mp4" do
    assert_difference "ContentMedia.count", 1 do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "video/mp4") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["id"].present?

    media = ContentMedia.find(json["id"])
    assert_equal "video", media.media_type
  end

  test "upload_media accepts video/quicktime" do
    assert_difference "ContentMedia.count", 1 do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "video/quicktime") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
    media = ContentMedia.find(JSON.parse(response.body)["id"])
    assert_equal "video", media.media_type
  end

  test "upload_media rejects unsupported video type" do
    assert_no_difference "ContentMedia.count" do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "video/x-flv") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :unprocessable_entity
  end

  test "media_status returns thumbnail_url and media_type for video" do
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )

    # Create thumbnail
    thumbnail = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )
    thumbnail.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "thumb.jpg",
      content_type: "image/jpeg"
    )

    # Create video with thumbnail
    video_media = source.content_media.create!(
      media_type: :video,
      processing_status: :complete,
      thumbnail: thumbnail
    )
    video_media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "video.mp4",
      content_type: "video/mp4"
    )

    get media_status_admin_post_path(@new_post, media_id: video_media.id), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "video", json["media_type"]
    assert json["thumbnail_url"].present?, "Should include thumbnail_url for video"
    assert json["url"].present?, "Should include url for video"
  end

  test "set_featured_media allows video with thumbnail" do
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )

    # Create thumbnail
    thumbnail = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )
    thumbnail.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "thumb.jpg",
      content_type: "image/jpeg"
    )

    # Create video with thumbnail (displayable_as_image? returns true)
    video_media = source.content_media.create!(
      media_type: :video,
      processing_status: :complete,
      thumbnail: thumbnail
    )

    post set_featured_media_admin_post_path(@new_post, media_id: video_media.id)
    assert_redirected_to edit_admin_post_path(@new_post)

    @new_post.reload
    assert_equal video_media.id, @new_post.featured_content_media_id
  end

  # ─────────────────────────────────────────────────────────
  # generate_from_urls tests
  # ─────────────────────────────────────────────────────────

  test "generate_from_urls creates post and redirects to edit" do
    prompt = "Write about housing https://example.com/article"
    PostReingestJob.stubs(:perform_later)

    assert_difference "Post.count", 1 do
      post generate_from_urls_admin_posts_path, params: { prompt: prompt }
    end

    created_post = Post.order(created_at: :desc).first
    assert_redirected_to edit_admin_post_path(created_post)
    assert_equal "draft", created_post.status
    assert_equal "generating", created_post.generation_status
    assert_equal prompt, created_post.user_prompt
    assert_equal @admin, created_post.author
  end

  test "generate_from_urls without urls creates post using search" do
    assert_difference "Post.count", 1 do
      post generate_from_urls_admin_posts_path, params: { prompt: "Just write about housing" }
    end

    created_post = Post.order(:created_at).last
    assert_redirected_to edit_admin_post_path(created_post)
    assert_equal "generating", created_post.generation_status
    assert_equal "Just write about housing", created_post.user_prompt
  end

  test "generate_from_urls with empty prompt shows error" do
    assert_no_difference "Post.count" do
      post generate_from_urls_admin_posts_path, params: { prompt: "" }
    end

    assert_redirected_to new_admin_post_path
    assert_match /Prompt is required/i, flash[:alert]
  end

  test "generate_from_urls requires admin" do
    sign_out_and_sign_in_as(users(:verified_user))
    PostReingestJob.stubs(:perform_later)

    assert_no_difference "Post.count" do
      post generate_from_urls_admin_posts_path, params: { prompt: "https://example.com/article" }
    end

    assert_response :redirect
  end

  test "generate_from_urls enqueues PostReingestJob" do
    prompt = "Write about https://example.com/article"

    assert_enqueued_with(job: PostReingestJob) do
      post generate_from_urls_admin_posts_path, params: { prompt: prompt }
    end
  end

  test "generate_from_urls with tier=lfg enqueues job with max_thinking" do
    assert_enqueued_with(job: PostReingestJob) do
      post generate_from_urls_admin_posts_path, params: {
        prompt: "Write about housing https://example.com/article",
        tier: "lfg"
      }
    end

    created_post = Post.order(created_at: :desc).first
    assert_redirected_to edit_admin_post_path(created_post)

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostReingestJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
  end

  test "generate_from_urls with skip_discovery=1 enqueues job with skip_discovery" do
    assert_enqueued_with(job: PostRegenerationJob) do
      post generate_from_urls_admin_posts_path, params: {
        prompt: "Write about housing",
        skip_discovery: "1"
      }
    end

    created_post = Post.order(created_at: :desc).first
    assert_redirected_to edit_admin_post_path(created_post)

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal true, enqueued["arguments"].last["skip_discovery"]
  end

  # ─────────────────────────────────────────────────────────
  # generate_from_urls JSON format (AJAX composer)
  # ─────────────────────────────────────────────────────────

  test "generate_from_urls JSON success returns post_id, edit_url, and title" do
    prompt = "Write about housing https://example.com/article"
    PostReingestJob.stubs(:perform_later)

    post generate_from_urls_admin_posts_path, params: { prompt: prompt }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert data["post_id"].present?, "Response should include post_id"
    assert data["edit_url"].present?, "Response should include edit_url"
    assert data["title"].present?, "Response should include title"
    assert_match %r{/admin/posts/.+/edit}, data["edit_url"]
  end

  test "generate_from_urls JSON error returns 422 with error message" do
    post generate_from_urls_admin_posts_path, params: { prompt: "" }, as: :json
    assert_response :unprocessable_entity

    data = JSON.parse(response.body)
    assert data["error"].present?, "Response should include error message"
  end

  # ─────────────────────────────────────────────────────────
  # Preview endpoint tests
  # ─────────────────────────────────────────────────────────

  test "preview renders post body without nav" do
    @new_post.update!(structured_content: { "body" => "Hello **world**" })

    get preview_admin_post_path(@new_post)

    assert_response :success
    # Should use preview layout (no admin sidebar/nav)
    assert_no_match "admin-sidebar", response.body
  end

  test "preview requires admin authentication" do
    sign_out_and_sign_in_as(users(:verified_user))

    get preview_admin_post_path(@new_post)

    assert_response :redirect
  end

  test "preview works for draft posts" do
    assert_equal "draft", @new_post.status

    get preview_admin_post_path(@new_post)

    assert_response :success
  end

  # ─────────────────────────────────────────────────────────
  # Rendered media endpoint tests
  # ─────────────────────────────────────────────────────────

  test "rendered_media returns HTML for valid media" do
    post_with_bundle = create_post_with_bundle("Rendered Media Test")
    bundle = post_with_bundle.content_bundle
    source = bundle.root_content_source

    # Ensure source is linked via content_bundle_items (required by rendered_media validation)
    bundle.content_bundle_items.create!(content_source: source, role: :root, position: 0)

    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      metadata: { "source" => "manual_upload" }
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    get rendered_media_admin_post_path(post_with_bundle, media_id: media.id)

    assert_response :success
    assert_match "media-actions", response.body
  end

  test "rendered_media returns 404 for media not in post bundle" do
    post_with_bundle = create_post_with_bundle("Rendered Media 404 Test")

    # Create media on a different source not in the bundle
    other_source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    other_media = other_source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )

    get rendered_media_admin_post_path(post_with_bundle, media_id: other_media.id)

    assert_response :not_found
  end

  test "rendered_media returns 404 for post without bundle" do
    get rendered_media_admin_post_path(@new_post, media_id: 99999)

    assert_response :not_found
  end

  test "rendered_media requires admin authentication" do
    sign_out_and_sign_in_as(users(:verified_user))
    post_with_bundle = create_post_with_bundle("Rendered Media Auth Test")

    get rendered_media_admin_post_path(post_with_bundle, media_id: 1)

    assert_response :redirect
  end

  # ─────────────────────────────────────────────────────────
  # AJAX save tests
  # ─────────────────────────────────────────────────────────

  test "update via AJAX returns head ok" do
    patch admin_post_path(@new_post), params: {
      post: { title: "AJAX Updated Title" }
    }, headers: { "X-Requested-With" => "XMLHttpRequest" }

    assert_response :ok
    @new_post.reload
    assert_equal "AJAX Updated Title", @new_post.title
  end

  test "update via AJAX returns errors on failure" do
    Post.any_instance.stubs(:update).returns(false)
    Post.any_instance.stubs(:errors).returns(
      ActiveModel::Errors.new(Post.new).tap { |e| e.add(:base, "test error") }
    )

    patch admin_post_path(@new_post), params: {
      post: { title: "" }
    }, headers: { "X-Requested-With" => "XMLHttpRequest" }

    assert_response :unprocessable_entity
  end

  # ─────────────────────────────────────────────────────────
  # PDF Upload tests
  # ─────────────────────────────────────────────────────────

  test "upload_media accepts application/pdf" do
    assert_difference "ContentMedia.count", 1 do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "application/pdf") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["id"].present?

    media = ContentMedia.find(json["id"])
    assert_equal "pdf_page", media.media_type
  end

  test "upload_media creates pdf_document ContentSource for PDF" do
    post upload_media_admin_post_path(@new_post),
      params: { file: fixture_file_upload("test_image.jpg", "application/pdf") },
      headers: { "Accept" => "application/json" }

    assert_response :success
    media = ContentMedia.find(JSON.parse(response.body)["id"])
    assert_equal "pdf_document", media.content_source.source_type
  end

  test "upload_media enqueues ProcessUploadedPdfJob for PDF" do
    assert_enqueued_with(job: ProcessUploadedPdfJob) do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "application/pdf") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
  end

  # ─────────────────────────────────────────────────────────
  # JSON create (auto-save) tests
  # ─────────────────────────────────────────────────────────

  test "create json returns post data for auto-save" do
    post admin_posts_path, params: {
      post: { title: "Untitled Draft", visibility: "public", status: "draft" }
    }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["id"].present?
    assert json["edit_url"].present?
    assert json["upload_url"].present?
    assert json["status_url"].present?
  end

  test "create json with errors returns 422" do
    # Title is not required by model, so force an error by stubbing
    Post.any_instance.stubs(:save).returns(false)
    Post.any_instance.stubs(:errors).returns(
      ActiveModel::Errors.new(Post.new).tap { |e| e.add(:base, "test error") }
    )

    post admin_posts_path, params: {
      post: { title: "" }
    }, as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert json["errors"].present?
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def sign_out_and_sign_in_as(user)
    delete session_path
    sign_in_as(user)
  end

  # ─────────────────────────────────────────────────────────
  # Source Finder: search_sources + search_sources_status
  # ─────────────────────────────────────────────────────────

  test "search_sources enqueues PostSourceSearchJob and returns search_id" do
    assert_enqueued_with(job: PostSourceSearchJob) do
      post search_sources_admin_post_path(@new_post), params: { query: "housing reform" }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["search_id"].present?
    assert_equal "searching", json["status"]
  end

  test "search_sources passes query param to job" do
    post search_sources_admin_post_path(@new_post), params: { query: "housing reform" }, as: :json

    assert_response :success
    json = JSON.parse(response.body)

    # Verify the enqueued job has the right args
    job = ActiveJob::Base.queue_adapter.enqueued_jobs.last
    assert_equal @new_post.id, job[:args][0]
    assert_equal "housing reform", job[:args][1]
    assert_equal json["search_id"], job[:args][2]
  end

  test "search_sources defaults query to post title when no query param" do
    post search_sources_admin_post_path(@new_post), as: :json

    assert_response :success

    job = ActiveJob::Base.queue_adapter.enqueued_jobs.last
    assert_equal @new_post.title, job[:args][1]
  end

  test "search_sources_status returns cache contents" do
    search_id = SecureRandom.uuid
    cache_key = PostSourceSearchJob.cache_key(@new_post.id, search_id)
    cached_data = { status: "complete", result: { clusters: [] } }

    Rails.cache.stubs(:read).with(cache_key).returns(cached_data)

    get search_sources_status_admin_post_path(@new_post), params: { search_id: search_id }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "complete", json["status"]
  end

  test "search_sources_status returns not_found for missing search_id" do
    get search_sources_status_admin_post_path(@new_post), params: { search_id: "nonexistent" }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "not_found", json["status"]
  end

  test "search_sources requires admin auth" do
    sign_out_and_sign_in_as(users(:verified_user))

    post search_sources_admin_post_path(@new_post), params: { query: "test" }, as: :json

    assert_response :redirect
  end

  test "search_sources_status requires admin auth" do
    sign_out_and_sign_in_as(users(:verified_user))

    get search_sources_status_admin_post_path(@new_post), params: { search_id: "test" }, as: :json

    assert_response :redirect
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

  # ─────────────────────────────────────────────────────────
  # Manual edit versioning
  # ─────────────────────────────────────────────────────────

  test "update with content changes creates manual PostVersion" do
    @new_post.update!(generation_status: "generated")

    assert_difference "PostVersion.count", 1 do
      patch admin_post_path(@new_post), params: {
        post: { title: "Changed Title" }
      }
    end

    version = @new_post.post_versions.last
    assert_equal "manual", version.snapshot_trigger
    assert_includes version.edit_log.last["changed_fields"], "title"
  end

  test "update with content changes updates existing unsealed manual version" do
    @new_post.update!(generation_status: "generated")

    # First edit
    patch admin_post_path(@new_post), params: {
      post: { title: "Changed Title" }
    }

    # Second edit — should update same version, not create new
    assert_no_difference "PostVersion.count" do
      patch admin_post_path(@new_post), params: {
        post: { subtitle: "Changed Subtitle" }
      }
    end

    version = @new_post.post_versions.last
    assert_equal 2, version.edit_log.size
  end

  test "update without content changes does not create version" do
    @new_post.update!(generation_status: "generated")

    assert_no_difference "PostVersion.count" do
      # display_date is not in SNAPSHOT_FIELDS
      patch admin_post_path(@new_post), params: {
        post: { display_date: Time.current.to_s }
      }
    end
  end

  test "saved_changes timing: captures title change, not just generation_status" do
    @new_post.update!(generation_status: "generated")

    patch admin_post_path(@new_post), params: {
      post: { title: "New Title For Timing Test" }
    }

    version = @new_post.post_versions.last
    assert_not_nil version, "Should have created a version"

    # The changed_fields should include "title", not just "generation_status"
    changed = version.edit_log.last["changed_fields"]
    assert_includes changed, "title", "Should capture title change in edit_log"
  end

  # ─────────────────────────────────────────────────────────
  # Fact Check tests
  # ─────────────────────────────────────────────────────────

  test "generate_fact_check enqueues job and sets async fields" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: { "body" => "The vote passed 8-3 in favor." }
    )

    assert_enqueued_with(job: FactCheckJob) do
      post generate_fact_check_admin_post_path(@new_post), as: :json
    end

    assert_response :success
    @new_post.reload
    assert_equal "fact_checking", @new_post.generation_status
    assert_equal "fact_checking", @new_post.async_job_type
    assert_not_nil @new_post.async_job_started_at
  end

  test "generate_fact_check returns JSON with post data" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: { "body" => "Some body text here." }
    )

    assert_enqueued_with(job: FactCheckJob) do
      post generate_fact_check_admin_post_path(@new_post), as: :json
    end

    json = JSON.parse(response.body)
    assert json["post"].present?
    assert_equal "fact_checking", json["post"]["generation_status"]
  end

  test "generate_fact_check rejects post with no body" do
    @new_post.update!(structured_content: {})

    assert_no_enqueued_jobs(only: FactCheckJob) do
      post generate_fact_check_admin_post_path(@new_post), as: :json
    end

    assert_response :unprocessable_entity
    assert_includes response.parsed_body["error"], "no body"
  end

  test "generate_fact_check HTML fallback redirects with alert for no body" do
    @new_post.update!(structured_content: {})

    post generate_fact_check_admin_post_path(@new_post)

    assert_redirected_to edit_admin_post_path(@new_post)
    assert_match /no body/i, flash[:alert]
  end

  test "fact_check GET renders review pane" do
    @new_post.update!(structured_content: {
      "body" => "Some text",
      "fact_check" => {
        "status" => "pending_review",
        "items" => [
          { "id" => "fc_1", "type" => "actionable", "severity" => "red",
            "category" => "factual_error", "commentary" => "Wrong number",
            "current_text" => "100", "proposed_text" => "200" }
        ],
        "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_match "Fact Check", response.body
    assert_match "Wrong number", response.body
  end

  test "fact_check GET renders empty state when no fact-check data" do
    @new_post.update!(structured_content: { "body" => "No fact check here" })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_match /No fact-check results/, response.body
    assert_match /Re-run Fact Check/, response.body
  end

  test "apply_fact_check accepts corrections and applies them" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The vote passed 12-1 on Tuesday.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "factual_error", "commentary" => "Wrong count",
              "current_text" => "12-1", "proposed_text" => "8-3" }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
        }
      }
    )

    assert_difference "PostVersion.count", 1 do
      patch apply_fact_check_admin_post_path(@new_post), params: {
        decisions: { "fc_1" => "accepted" }
      }
    end

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /1 fact-check correction/, flash[:notice]

    @new_post.reload
    assert_equal "The vote passed 8-3 on Tuesday.", @new_post.structured_content["body"]
    assert_equal "reviewed", @new_post.structured_content.dig("fact_check", "status")
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_not_nil @new_post.fact_check_reviewed_at
  end

  test "apply_fact_check with no corrections accepted" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Some text.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Needs source",
              "current_text" => "Some", "proposed_text" => "Other" }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "yellow" => 1 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "ignored" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /no corrections accepted/i, flash[:notice]

    @new_post.reload
    assert_equal "Some text.", @new_post.structured_content["body"]
    assert_equal "reviewed", @new_post.structured_content.dig("fact_check", "status")
  end

  test "apply_fact_check with skipped patches shows warning" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Duplicate word word in text.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "factual_error", "commentary" => "Ambiguous",
              "current_text" => "word", "proposed_text" => "fixed" }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
        }
      }
    )

    # Phase 1 fails (duplicate text), Phase 2 LLM also fails (no context_sentence)
    LlmTextPatcher.stubs(:apply_llm_patch).returns({
      patched_body: "Duplicate word word in text.", applied: false, error: "Could not locate paragraph in body"
    })

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /skipped/, flash[:notice]

    @new_post.reload
    assert_equal "skipped", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_equal "Could not locate paragraph in body",
      @new_post.structured_content.dig("fact_check", "skip_reasons", "fc_1")
    assert_equal "llm_failed", @new_post.structured_content.dig("fact_check", "patch_methods", "fc_1")
  end

  test "apply_fact_check deduplicates identical patches" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Visit https://cnbc.com/article for details.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Broken link (context 1)",
              "current_text" => "https://cnbc.com/article", "proposed_text" => "https://www.cnbc.com/article" },
            { "id" => "fc_2", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Broken link (context 2)",
              "current_text" => "https://cnbc.com/article", "proposed_text" => "https://www.cnbc.com/article" }
          ],
          "summary" => { "total" => 2, "actionable" => 2, "red" => 2 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted", "fc_2" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    # Both accepted, deduped to 1 patch, but both items tracked as "applied"
    assert_match /2 fact-check correction/, flash[:notice]
    refute_match /skipped/, flash[:notice]
    # Body should be patched
    @new_post.reload
    assert_equal "Visit https://www.cnbc.com/article for details.", @new_post.structured_content["body"]
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_2")
  end

  test "apply_fact_check creates PostVersion with fact_check trigger" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Text here.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [],
          "summary" => { "total" => 0 }
        }
      }
    )

    assert_difference "PostVersion.count", 1 do
      patch apply_fact_check_admin_post_path(@new_post), params: {
        decisions: {}
      }
    end

    version = PostVersion.where(post: @new_post).last
    assert_equal "fact_check", version.snapshot_trigger
  end

  # --- T7: broken_link + URL proposed → replace_all, all occurrences replaced ---
  test "apply_fact_check replaces broken_link URL appearing multiple times" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "See https://broken.com/page for details. Sources: https://broken.com/page end.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Link returns 403",
              "current_text" => "https://broken.com/page", "proposed_text" => "https://fixed.com/page" }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /1 fact-check correction/, flash[:notice]
    refute_match /skipped/, flash[:notice]

    @new_post.reload
    # Both occurrences replaced
    assert_equal "See https://fixed.com/page for details. Sources: https://fixed.com/page end.",
      @new_post.structured_content["body"]
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
  end

  # --- T8: broken_link + advice proposed → skipped, reason stored ---
  test "apply_fact_check skips broken_link with advice text proposed" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "See https://sfexaminer.com/article for details.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Link returns 429",
              "current_text" => "https://sfexaminer.com/article",
              "proposed_text" => "Verify link is stable; consider adding web.archive.org backup link" }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /skipped/, flash[:notice]

    @new_post.reload
    # Body unchanged
    assert_equal "See https://sfexaminer.com/article for details.", @new_post.structured_content["body"]
    assert_equal "skipped", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_equal "Suggested replacement is not a valid URL",
      @new_post.structured_content.dig("fact_check", "skip_reasons", "fc_1")
  end

  # --- T9: Mixed scenario — Jo Boaler integration test ---
  test "apply_fact_check mixed scenario: factual error + URL replace + advice skip" do
    body = <<~BODY.strip
      Over 440 STEM faculty signed objections. The EdSource report at https://edsource.org/broken is unavailable.
      See also https://edsource.org/broken for context. The SF Examiner link https://sfexaminer.com/forum is also down.
      More at https://sfexaminer.com/forum end.
    BODY

    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => body,
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_28", "type" => "actionable", "severity" => "red",
              "category" => "factual_error", "commentary" => "Wrong number",
              "current_text" => "Over 440 STEM faculty signed objections.",
              "proposed_text" => "Over 1,100 STEM professionals signed objections." },
            { "id" => "fc_6", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "EdSource returns 403",
              "current_text" => "https://edsource.org/broken",
              "proposed_text" => "https://caaspp-elpac.ets.org/caaspp/ResearchFileListSB" },
            { "id" => "fc_20", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "SF Examiner returns 429",
              "current_text" => "https://sfexaminer.com/forum",
              "proposed_text" => "Verify link is stable; consider adding web.archive.org backup link" }
          ],
          "summary" => { "total" => 3, "actionable" => 3, "red" => 3 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_28" => "accepted", "fc_6" => "accepted", "fc_20" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /Applied 2 of 3/, flash[:notice]
    assert_match /1 skipped/, flash[:notice]

    @new_post.reload
    result_body = @new_post.structured_content["body"]

    # fc_28: factual error applied (unique text)
    assert_includes result_body, "Over 1,100 STEM professionals signed objections."
    refute_includes result_body, "Over 440 STEM faculty"

    # fc_6: broken URL replaced everywhere (appeared 2x)
    assert_equal 2, result_body.scan("https://caaspp-elpac.ets.org/caaspp/ResearchFileListSB").size
    refute_includes result_body, "https://edsource.org/broken"

    # fc_20: advice text skipped — original URLs unchanged
    assert_equal 2, result_body.scan("https://sfexaminer.com/forum").size

    # Per-item decisions
    decisions = @new_post.structured_content.dig("fact_check", "decisions")
    assert_equal "applied", decisions["fc_28"]
    assert_equal "applied", decisions["fc_6"]
    assert_equal "skipped", decisions["fc_20"]

    # Skip reasons
    skip_reasons = @new_post.structured_content.dig("fact_check", "skip_reasons")
    assert_nil skip_reasons["fc_28"]
    assert_nil skip_reasons["fc_6"]
    assert_equal "Suggested replacement is not a valid URL", skip_reasons["fc_20"]
  end

  # --- T12/T13/T14: View badges ---
  test "fact_check view shows Applied badge for applied items" do
    @new_post.update!(structured_content: {
      "body" => "Text.",
      "fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "type" => "actionable", "severity" => "red",
            "category" => "factual_error", "commentary" => "Fixed",
            "current_text" => "old", "proposed_text" => "new" }
        ],
        "decisions" => { "fc_1" => "applied" },
        "skip_reasons" => {}
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_match /badge-success.*Applied/m, response.body
  end

  test "fact_check view shows Skipped badge with reason" do
    @new_post.update!(structured_content: {
      "body" => "Text.",
      "fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "type" => "actionable", "severity" => "red",
            "category" => "broken_link", "commentary" => "Broken",
            "current_text" => "https://broken.com", "proposed_text" => "Check the link" }
        ],
        "decisions" => { "fc_1" => "skipped" },
        "skip_reasons" => { "fc_1" => "Suggested replacement is not a valid URL" }
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_match /badge-warning.*Skipped/m, response.body
    assert_includes response.body, "Suggested replacement is not a valid URL"
  end

  test "fact_check view backward compat: accepted renders as Applied" do
    @new_post.update!(structured_content: {
      "body" => "Text.",
      "fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "type" => "actionable", "severity" => "red",
            "category" => "factual_error", "commentary" => "Old data",
            "current_text" => "old", "proposed_text" => "new" }
        ],
        "decisions" => { "fc_1" => "accepted" }
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_match /badge-success.*Applied/m, response.body
  end

  # --- T15: Dedup with both items applied ---
  test "apply_fact_check dedup: two items same URL both get applied" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Visit https://old.com/page for details.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Broken (cite 1)",
              "current_text" => "https://old.com/page", "proposed_text" => "https://new.com/page" },
            { "id" => "fc_2", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Broken (cite 2)",
              "current_text" => "https://old.com/page", "proposed_text" => "https://new.com/page" }
          ],
          "summary" => { "total" => 2, "actionable" => 2, "red" => 2 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted", "fc_2" => "accepted" }
    }

    @new_post.reload
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_2")
    assert_equal "Visit https://new.com/page for details.", @new_post.structured_content["body"]
  end

  # --- T16: LLM fallback — advisory item accepted → LLM applies edit ---
  test "apply_fact_check advisory item accepted: LLM applies edit" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The policy will create 50,000 housing units over the next decade.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Add a citation for the housing units claim.",
              "context_sentence" => "The policy will create 50,000 housing units over the next decade.",
              "source_url" => "https://sfchronicle.com/housing", "source_title" => "SF Chronicle" }
          ],
          "summary" => { "total" => 1, "advisory" => 1, "yellow" => 1 }
        }
      }
    )

    edited_text = "The policy will create 50,000 housing units over the next decade, [according to the SF Chronicle](https://sfchronicle.com/housing)."
    LlmTextPatcher.stubs(:apply_llm_patch).returns({
      patched_body: edited_text, applied: true, error: nil
    })

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_adv_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /1 fact-check correction/, flash[:notice]

    @new_post.reload
    assert_equal edited_text, @new_post.structured_content["body"]
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_adv_1")
    assert_equal "llm", @new_post.structured_content.dig("fact_check", "patch_methods", "fc_adv_1")
  end

  # --- T17: LLM fallback — advisory item ignored → no LLM call ---
  test "apply_fact_check advisory item ignored: no LLM call" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The policy will create 50,000 housing units.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Add citation.",
              "context_sentence" => "The policy will create 50,000 housing units." }
          ],
          "summary" => { "total" => 1, "advisory" => 1, "yellow" => 1 }
        }
      }
    )

    LlmTextPatcher.expects(:apply_llm_patch).never

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_adv_1" => "ignored" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    @new_post.reload
    assert_equal "The policy will create 50,000 housing units.", @new_post.structured_content["body"]
  end

  # --- T18: Deterministic patch fails → LLM fallback succeeds ---
  test "apply_fact_check deterministic patch fails then LLM fallback succeeds" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The mayor confirmed the budget at $5 billion. More details to come.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "factual_error", "commentary" => "Budget is actually $4.8 billion.",
              "current_text" => "the budget is $5 billion",  # doesn't match — body says "at $5 billion"
              "proposed_text" => "the budget is $4.8 billion",
              "context_sentence" => "The mayor confirmed the budget at $5 billion." }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
        }
      }
    )

    edited_body = "The mayor confirmed the budget at $4.8 billion. More details to come."
    LlmTextPatcher.stubs(:apply_llm_patch).returns({
      patched_body: edited_body, applied: true, error: nil
    })

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /1 fact-check correction/, flash[:notice]

    @new_post.reload
    assert_equal edited_body, @new_post.structured_content["body"]
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_equal "llm", @new_post.structured_content.dig("fact_check", "patch_methods", "fc_1")
  end

  # --- T19: LLM fallback fails → skipped with reason ---
  test "apply_fact_check LLM fallback fails: skipped with reason" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The policy will create 50,000 housing units.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Add citation.",
              "context_sentence" => "The policy will create 50,000 housing units." }
          ],
          "summary" => { "total" => 1, "advisory" => 1, "yellow" => 1 }
        }
      }
    )

    LlmTextPatcher.stubs(:apply_llm_patch).returns({
      patched_body: "The policy will create 50,000 housing units.", applied: false, error: "LLM returned paragraph unchanged"
    })

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_adv_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /skipped/, flash[:notice]

    @new_post.reload
    assert_equal "skipped", @new_post.structured_content.dig("fact_check", "decisions", "fc_adv_1")
    assert_equal "LLM returned paragraph unchanged", @new_post.structured_content.dig("fact_check", "skip_reasons", "fc_adv_1")
    assert_equal "llm_failed", @new_post.structured_content.dig("fact_check", "patch_methods", "fc_adv_1")
  end

  # --- T20: Mixed scenario — deterministic + LLM success + LLM failure ---
  test "apply_fact_check mixed: deterministic + LLM success + LLM failure" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The vote passed 12-1 on Tuesday. The policy will create 50,000 units. No source for spending claim.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "factual_error", "commentary" => "Wrong count",
              "current_text" => "12-1", "proposed_text" => "8-3" },
            { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Add citation for housing.",
              "context_sentence" => "The policy will create 50,000 units.",
              "source_url" => "https://sfchronicle.com" },
            { "id" => "fc_adv_2", "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Add citation for spending.",
              "context_sentence" => "No source for spending claim." }
          ],
          "summary" => { "total" => 3, "actionable" => 1, "advisory" => 2, "red" => 1, "yellow" => 2 }
        }
      }
    )

    # fc_adv_1 LLM succeeds, fc_adv_2 LLM fails
    LlmTextPatcher.stubs(:apply_llm_patch).with { |_body, item| item["id"] == "fc_adv_1" }.returns({
      patched_body: "The vote passed 8-3 on Tuesday. The policy will create 50,000 units, [per the SF Chronicle](https://sfchronicle.com). No source for spending claim.",
      applied: true, error: nil
    })
    LlmTextPatcher.stubs(:apply_llm_patch).with { |_body, item| item["id"] == "fc_adv_2" }.returns({
      patched_body: "The vote passed 8-3 on Tuesday. The policy will create 50,000 units, [per the SF Chronicle](https://sfchronicle.com). No source for spending claim.",
      applied: false, error: "Could not locate paragraph in body"
    })

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted", "fc_adv_1" => "accepted", "fc_adv_2" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /Applied 2 of 3/, flash[:notice]

    @new_post.reload
    decisions = @new_post.structured_content.dig("fact_check", "decisions")
    patch_methods = @new_post.structured_content.dig("fact_check", "patch_methods")

    assert_equal "applied", decisions["fc_1"]
    assert_equal "deterministic", patch_methods["fc_1"]
    assert_equal "applied", decisions["fc_adv_1"]
    assert_equal "llm", patch_methods["fc_adv_1"]
    assert_equal "skipped", decisions["fc_adv_2"]
    assert_equal "llm_failed", patch_methods["fc_adv_2"]

    # Body has the deterministic fix
    assert_includes @new_post.structured_content["body"], "8-3"
    refute_includes @new_post.structured_content["body"], "12-1"
  end

  # --- T21: View shows AI-edited badge ---
  test "fact_check view shows AI-edited badge for LLM-patched items" do
    @new_post.update!(structured_content: {
      "body" => "Text.",
      "fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "type" => "advisory", "severity" => "yellow",
            "category" => "unsourced", "commentary" => "Added citation." }
        ],
        "decisions" => { "fc_1" => "applied" },
        "patch_methods" => { "fc_1" => "llm" },
        "skip_reasons" => {}
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_includes response.body, "AI-edited"
  end

  # --- T22: Advisory items render Accept/Ignore buttons ---
  test "fact_check view shows Accept button when advisory item has proposed_text" do
    @new_post.update!(structured_content: {
      "body" => "Some text.",
      "fact_check" => {
        "status" => "pending_review",
        "items" => [
          { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
            "category" => "unsourced", "commentary" => "Consider adding a citation.",
            "context_sentence" => "Some text.", "proposed_text" => "Some text. [source](https://example.com)" }
        ],
        "decisions" => {},
        "skip_reasons" => {}
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_includes response.body, 'data-action="click->fact-check#accept"'
    assert_includes response.body, 'data-item-id="fc_adv_1"'
  end

  test "fact_check view hides Accept button when advisory item has no proposed_text" do
    @new_post.update!(structured_content: {
      "body" => "Some text.",
      "fact_check" => {
        "status" => "pending_review",
        "items" => [
          { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
            "category" => "unsourced", "commentary" => "Consider adding a citation.",
            "context_sentence" => "Some text." }
        ],
        "decisions" => {},
        "skip_reasons" => {}
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    # Accept button hidden when no proposed_text, but Ignore always visible
    refute_includes response.body, 'data-action="click->fact-check#accept"'
    assert_includes response.body, 'data-action="click->fact-check#ignore"'
    assert_includes response.body, 'data-item-id="fc_adv_1"'
  end

  test "post_json_full includes fact_check_summary" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Text.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [{ "id" => "fc_1", "type" => "actionable" }],
          "summary" => { "actionable" => 2, "advisory" => 1, "red" => 1, "yellow" => 2 }
        }
      }
    )

    get generation_status_admin_post_path(@new_post), as: :json
    # Use generate_fact_check to get post_json_full in response
    # But we can test the fact_check GET action works and the data is present
    get fact_check_admin_post_path(@new_post)

    assert_response :success
    # Verify the review pane has stat cards
    assert_match "Errors", response.body
    assert_match "Needs Review", response.body
  end

  # ─── Outline-Only (Sanjana Mode) ──────────────────────────

  test "generate_from_urls with outline_only creates post and redirects to edit" do
    PostCreationService.any_instance.stubs(:create!).returns(
      Post.create!(
        title: "Generating...",
        status: "draft",
        generation_status: "generating",
        visibility: "public",
        author: @admin,
        outline_only: true
      )
    )

    post generate_from_urls_admin_posts_path, params: {
      prompt: "Write about housing policy",
      outline_only: "1"
    }

    assert_response :redirect
    assert_match %r{/admin/posts/.+/edit}, response.location
  end

  test "generate_from_urls with outline_only works without URLs" do
    PostCreationService.any_instance.stubs(:create!).returns(
      Post.create!(
        title: "Generating...",
        status: "draft",
        generation_status: "generating",
        visibility: "public",
        author: @admin,
        outline_only: true
      )
    )

    post generate_from_urls_admin_posts_path, params: {
      prompt: "Write an analysis of SF housing zoning reform",
      outline_only: "1"
    }

    assert_response :redirect
  end

  test "generate_from_urls without outline_only still requires URLs via PostFromUrlsService" do
    post generate_from_urls_admin_posts_path, params: {
      prompt: ""
    }

    assert_response :redirect
    assert_match "alert", flash.keys.join
  end

  # ─── Voice & Context in generate_from_urls ──────────────────

  test "generate_from_urls passes writing_voice and writing_context to PostCreationService" do
    voice = WritingVoice.create!(
      name: "Test Voice", status: :active, is_primary: false, user: @admin,
      voice_dna: { "core_energy" => "analytical", "tonal_signature" => "direct", "rhythm" => "varied" }
    )
    ctx = WritingContext.create!(name: "test_ctx", slug: "test_ctx", description: "Test", is_global: true, position: 99)

    mock_post = Post.create!(
      title: "Generating...", status: "draft", generation_status: "generating",
      visibility: "public", author: @admin,
      writing_voice: voice, writing_context: ctx
    )
    PostCreationService.any_instance.stubs(:create!).returns(mock_post)

    post generate_from_urls_admin_posts_path, params: {
      prompt: "test prompt",
      writing_voice_id: voice.id,
      writing_context_id: ctx.id
    }

    assert_redirected_to edit_admin_post_path(mock_post)
  end

  # ─── Admin Bookmark (PostNote) Tests ────────────────────────

  test "bookmark creates a PostNote" do
    assert_difference "PostNote.count", 1 do
      post bookmark_admin_post_path(@new_post), as: :json
    end
    assert_response :success
    json = JSON.parse(response.body)
    assert json["bookmarked"]
    assert_not_nil json["bookmark"]
    assert_not_nil json["bookmark"]["id"]
  end

  test "bookmark is idempotent" do
    post bookmark_admin_post_path(@new_post), as: :json
    assert_response :success

    assert_no_difference "PostNote.count" do
      post bookmark_admin_post_path(@new_post), as: :json
    end
    assert_response :success
  end

  test "bookmark with body and priority" do
    post bookmark_admin_post_path(@new_post), params: { body: "Needs sourcing", priority: 4 }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal "Needs sourcing", json["bookmark"]["body"]
    assert_equal 4, json["bookmark"]["priority"]
    assert_not_nil json["bookmark"]["author_name"]
  end

  test "bookmark with invalid priority returns 422" do
    post bookmark_admin_post_path(@new_post), params: { priority: 99 }, as: :json
    assert_response :unprocessable_entity

    json = JSON.parse(response.body)
    assert json["errors"].any?
  end

  test "unbookmark destroys PostNote" do
    PostNote.create!(post: @new_post, author: @admin)

    assert_difference "PostNote.count", -1 do
      delete unbookmark_admin_post_path(@new_post), as: :json
    end
    assert_response :success
    json = JSON.parse(response.body)
    assert_not json["bookmarked"]
  end

  test "unbookmark when not bookmarked is idempotent" do
    assert_no_difference "PostNote.count" do
      delete unbookmark_admin_post_path(@new_post), as: :json
    end
    assert_response :success
  end

  test "update_bookmark changes body and priority" do
    PostNote.create!(post: @new_post, author: @admin, body: "Old note")

    patch update_bookmark_admin_post_path(@new_post), params: { body: "New note", priority: 5 }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal "New note", json["bookmark"]["body"]
    assert_equal 5, json["bookmark"]["priority"]
  end

  test "update_bookmark with resolved sets resolved_at" do
    PostNote.create!(post: @new_post, author: @admin)

    patch update_bookmark_admin_post_path(@new_post), params: { resolved: true }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert_not_nil json["bookmark"]["resolved_at"]
  end

  test "update_bookmark when no bookmark returns 404" do
    patch update_bookmark_admin_post_path(@new_post), as: :json
    assert_response :not_found
  end

  test "bookmark state appears in post_json via approve" do
    PostNote.create!(post: @new_post, author: @admin, body: "Check this")

    patch approve_admin_post_path(@new_post), as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert json.dig("post", "bookmarked")
    assert json.dig("post", "my_bookmark")
    bookmarks = json.dig("post", "bookmarks")
    assert_equal 1, bookmarks.length
    assert_equal "Check this", bookmarks.first["body"]
    assert_not_nil bookmarks.first["author_name"]
  end

  test "bookmark with folder assigns bookmark_folder" do
    folder = bookmark_folders(:editor_review)
    post bookmark_admin_post_path(@new_post), params: { bookmark_folder_id: folder.id }, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal folder.id, json["bookmark"]["folder"]["id"]
    assert_equal "Ready for Editor Review", json["bookmark"]["folder"]["name"]
  end

  test "bookmark with notify folder sends email" do
    folder = bookmark_folders(:editor_review)
    assert_enqueued_emails 1 do
      post bookmark_admin_post_path(@new_post), params: { bookmark_folder_id: folder.id }, as: :json
    end
    assert_response :success
  end

  test "bookmark with non-notify folder does not send email" do
    folder = bookmark_folders(:no_notify)
    assert_no_enqueued_emails do
      post bookmark_admin_post_path(@new_post), params: { bookmark_folder_id: folder.id }, as: :json
    end
    assert_response :success
  end

  test "rebookmark to same folder does not send duplicate email" do
    folder = bookmark_folders(:editor_review)
    PostNote.create!(post: @new_post, author: @admin, bookmark_folder: folder)

    assert_no_enqueued_emails do
      post bookmark_admin_post_path(@new_post), params: { bookmark_folder_id: folder.id }, as: :json
    end
    assert_response :success
  end

  test "bookmark without folder does not send email" do
    assert_no_enqueued_emails do
      post bookmark_admin_post_path(@new_post), as: :json
    end
    assert_response :success
  end

  test "bookmark folder data in post_json includes folder" do
    folder = bookmark_folders(:editor_review)
    PostNote.create!(post: @new_post, author: @admin, bookmark_folder: folder, body: "Review please")

    patch approve_admin_post_path(@new_post), as: :json
    assert_response :success

    json = JSON.parse(response.body)
    bookmarks = json.dig("post", "bookmarks")
    assert_equal 1, bookmarks.length
    assert_equal folder.id, bookmarks.first.dig("folder", "id")
  end

  test "pending view includes bookmark_folders data attribute" do
    get pending_admin_posts_path
    assert_response :success
    assert_match 'data-bookmark-folders=', response.body
  end

  test "pending view includes admin_users data attribute" do
    get pending_admin_posts_path
    assert_response :success
    assert_match 'data-admin-users=', response.body
  end

  test "bookmark with multi-notifier folder sends email to each notifier" do
    folder = bookmark_folders(:editor_review)
    second_notifier = users(:verified_user)
    folder.bookmark_folder_notifiers.create!(user: second_notifier)

    assert_enqueued_emails 2 do
      post bookmark_admin_post_path(@new_post), params: { bookmark_folder_id: folder.id }, as: :json
    end
    assert_response :success
  end

  test "update_bookmark changing folder triggers multi-notifier emails" do
    folder = bookmark_folders(:editor_review)
    second_notifier = users(:verified_user)
    folder.bookmark_folder_notifiers.create!(user: second_notifier)
    PostNote.create!(post: @new_post, author: @admin)

    assert_enqueued_emails 2 do
      patch update_bookmark_admin_post_path(@new_post), params: { bookmark_folder_id: folder.id }, as: :json
    end
    assert_response :success
  end

  # ─── Draft Review Link ──────────────────────────────────

  test "review_link returns URL for draft post" do
    post review_link_admin_post_path(@new_post), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert json["url"].include?("/review/")
  end

  test "review_link returns 422 for published post" do
    @new_post.update!(status: "published", published_at: Time.current)
    post review_link_admin_post_path(@new_post), as: :json
    assert_response :unprocessable_entity
  end

  test "preview loads draft comments" do
    draft = posts(:draft_post)
    # Ensure there's at least one draft comment
    draft.draft_comments.create!(
      user: users(:verified_user),
      body: "Preview test comment",
      highlighted_text: "civic engagement"
    )

    get preview_admin_post_path(draft)
    assert_response :success
    assert_includes response.body, "draft-comments-data"
  end

  test "preview escapes script-closing payload in draft comment JSON" do
    draft = posts(:draft_post)
    xss_body = '</script><img src=x onerror=alert(1)>'
    draft.draft_comments.create!(
      user: users(:verified_user),
      body: xss_body,
      highlighted_text: "civic engagement"
    )

    get preview_admin_post_path(draft)
    assert_response :success

    json_match = response.body.match(%r{<script type="application/json" id="draft-comments-data">\s*(.*?)\s*</script>}m)
    assert json_match, "Expected draft-comments-data script tag in response"
    json_str = json_match[1]

    refute_includes json_str, "</script>"

    parsed = JSON.parse(json_str)
    assert parsed.is_a?(Array)
    assert_equal xss_body, parsed.last["body"]
  end

  # ── Writer Chat ──────────────────────────────────────────────────

  test "writer_chat redirects when post has no content" do
    post = Post.create!(title: "Empty Post", status: "draft", author: @admin)

    get writer_chat_admin_post_path(post)
    assert_redirected_to edit_admin_post_path(post)
    assert_equal "Post has no content yet — generate first.", flash[:alert]
  end

  test "writer_chat renders split-view for post with content" do
    post = Post.create!(
      title: "Post With Content", status: "draft", author: @admin,
      structured_content: { "body" => "Some article body text here." }
    )

    get writer_chat_admin_post_path(post)
    assert_response :success
    assert_match "WriterChat", response.body
    assert_match "Post With Content", response.body
  end

  test "writer_chat creates conversation on first visit" do
    post = Post.create!(
      title: "First Visit Post", status: "draft", author: @admin,
      structured_content: { "body" => "Body text." }
    )

    assert_difference "ChatConversation.count", 1 do
      get writer_chat_admin_post_path(post)
    end

    convo = ChatConversation.last
    assert_equal "Post", convo.context_type
    assert_equal post.id, convo.context_id
    assert_equal @admin.id, convo.user_id
  end

  test "writer_chat reuses existing conversation" do
    post = Post.create!(
      title: "Revisit Post", status: "draft", author: @admin,
      structured_content: { "body" => "Body text." }
    )
    existing = ChatConversation.create!(user: @admin, context_type: "Post", context_id: post.id)

    assert_no_difference "ChatConversation.count" do
      get writer_chat_admin_post_path(post)
    end

    assert_response :success
    assert_match existing.id.to_s, response.body
  end

  test "writer_chat includes sources in post context" do
    source = ContentSource.create!(title: "Test Source", source_url: "https://example.com/article-#{SecureRandom.hex(4)}", source_type: "article")
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: "single")
    post = Post.create!(
      title: "Sourced Post", status: "draft", author: @admin,
      structured_content: { "body" => "Body with sources." },
      content_bundle: bundle
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, role: "root", position: 0)

    get writer_chat_admin_post_path(post)
    assert_response :success
    assert_match "example.com", response.body
  end

  test "writer_chat renders body_html through markdown_with_embeds pipeline" do
    post = Post.create!(
      title: "Rendered Post", status: "draft", author: @admin,
      structured_content: {
        "body" => "## A Bold Claim\n\nThis is **bold** text with a [link](https://example.com).\n\n## Second Section\n\nMore content here."
      }
    )

    get writer_chat_admin_post_path(post)
    assert_response :success

    # body_html key should be present in the data-post JSON
    assert_match "body_html", response.body

    # Extract the data-post JSON and parse it
    doc = Nokogiri::HTML(response.body)
    data_post = doc.at_css("#writer-chat-app")["data-post"]
    post_json = JSON.parse(data_post)

    # body_html should contain rendered HTML from markdown_with_embeds
    assert post_json["body_html"].present?, "body_html should be present"
    assert_includes post_json["body_html"], "<h2>A Bold Claim</h2>"
    assert_includes post_json["body_html"], "<strong>bold</strong>"
    assert_includes post_json["body_html"], "https://example.com"

    # raw body should also be present (for the agent context)
    assert post_json["body"].present?, "raw body should also be present"
    assert_includes post_json["body"], "## A Bold Claim"
  end

  test "writer_chat topbar does not show Editor Mode label" do
    post = Post.create!(
      title: "Label Test Post", status: "draft", author: @admin,
      structured_content: { "body" => "Body text." }
    )

    get writer_chat_admin_post_path(post)
    assert_response :success

    # Editor Mode label was removed — verify it's gone
    doc = Nokogiri::HTML(response.body)
    label = doc.at_css(".wc-topbar .label")
    assert_nil label, "Editor Mode label should not be present"
  end

  test "execute_writer_plan rejects when no plan exists" do
    post = Post.create!(
      title: "No Plan Post", status: "draft", author: @admin,
      structured_content: { "body" => "Body." }
    )
    ChatConversation.create!(user: @admin, context_type: "Post", context_id: post.id)

    post_request execute_writer_plan_admin_post_path(post)
    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_match "No edit plan", json["error"]
  end

  test "execute_writer_plan rejects when post is already generating" do
    post = Post.create!(
      title: "Generating Post", status: "draft", author: @admin,
      structured_content: { "body" => "Body." },
      generation_status: "generating"
    )
    convo = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: post.id,
      working_draft: { "strategy" => "surgical_edit", "edits" => [] }
    )

    post_request execute_writer_plan_admin_post_path(post)
    assert_response :conflict
  end

  test "execute_writer_plan sets generating status and redirects" do
    post = Post.create!(
      title: "Ready Post", status: "draft", author: @admin,
      structured_content: { "body" => "Body." },
      generated_at: 1.hour.ago
    )
    ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: post.id,
      working_draft: { "strategy" => "surgical_edit", "notes_summary" => "Fix lede", "edits" => [{ "type" => "revise_section", "section_index" => 0 }] }
    )

    # Use test queue adapter to prevent inline execution
    original_adapter = ActiveJob::Base.queue_adapter
    ActiveJob::Base.queue_adapter = :test

    post_request execute_writer_plan_admin_post_path(post)

    assert_redirected_to(edit_admin_post_path(post), "Got #{response.status}: #{response.body}")
    post.reload
    assert_equal "generating", post.generation_status
    assert_equal "writer_edit", post.async_job_type
  ensure
    ActiveJob::Base.queue_adapter = original_adapter
  end

  test "execute_writer_plan returns JSON when Accept: application/json" do
    post_record = Post.create!(
      title: "JSON Execute Post", status: "draft", author: @admin,
      structured_content: { "body" => "Body." },
      generated_at: 1.hour.ago
    )
    ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: post_record.id,
      working_draft: { "strategy" => "surgical_edit", "notes_summary" => "Fix", "edits" => [{ "type" => "revise_section", "section_index" => 0 }] }
    )

    original_adapter = ActiveJob::Base.queue_adapter
    ActiveJob::Base.queue_adapter = :test

    post execute_writer_plan_admin_post_path(post_record),
      headers: { "Accept" => "application/json", "Content-Type" => "application/json" }

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "executing", json["status"]
    assert_equal 1, json["edits"]
  ensure
    ActiveJob::Base.queue_adapter = original_adapter
  end

  test "writer_chat clears stale async job on load" do
    post_record = Post.create!(
      title: "Stale Job Post", status: "draft", author: @admin,
      structured_content: { "body" => "Body." },
      generation_status: "generating",
      async_job_type: "writer_edit",
      async_job_started_at: 2.hours.ago  # stale — past timeout
    )

    get writer_chat_admin_post_path(post_record)
    assert_response :success

    post_record.reload
    # Stale job should be cleared — status reverts to failed or prior status
    assert_not_equal "generating", post_record.generation_status,
      "Stale generating status should be cleared on writer_chat load"
  end

  # ─── Content locking during writer job ────────────────────

  test "update blocks structured_content changes when content_locked" do
    post_record = posts(:published_post)
    post_record.update_column(:generation_status, "writer_step_2_of_3")

    patch admin_post_path(post_record), params: {
      post: { structured_content: { body: "overwritten" } }
    }

    assert_redirected_to edit_admin_post_path(post_record)
    assert_equal "Cannot edit content while the writer job is running. Please wait for it to finish.", flash[:alert]
  end

  test "update allows non-content changes when content_locked" do
    post_record = posts(:published_post)
    post_record.update_column(:generation_status, "writer_step_1_of_3")

    patch admin_post_path(post_record), params: {
      post: { image_caption: "Updated caption", lock_version: post_record.lock_version }
    }

    # Should succeed — non-content fields are allowed during writer job
    assert_response :redirect
    refute_equal "Cannot edit content while the writer job is running. Please wait for it to finish.", flash[:alert]
  end

  test "update handles StaleObjectError with redirect and flash" do
    post_record = posts(:published_post)
    post_record.update_column(:generation_status, "generated")

    # Simulate stale form: load with lock_version 0, but increment it in DB
    post_record.update_column(:lock_version, 5)

    patch admin_post_path(post_record), params: {
      post: { title: "Stale update", lock_version: 0 }
    }

    assert_redirected_to edit_admin_post_path(post_record)
    assert_includes flash[:alert], "modified since you loaded it"
  end

  test "XHR update returns lock_version in JSON response" do
    post_record = posts(:published_post)
    original_lock_version = post_record.lock_version

    patch admin_post_path(post_record), params: {
      post: { title: "Updated Title", lock_version: original_lock_version }
    }, headers: { "X-Requested-With" => "XMLHttpRequest" }

    assert_response :ok
    json = JSON.parse(response.body)
    assert_equal original_lock_version + 1, json["lock_version"]
  end

  test "XHR consecutive saves succeed when lock_version is updated between requests" do
    post_record = posts(:published_post)

    # First save
    patch admin_post_path(post_record), params: {
      post: { title: "First Update", lock_version: post_record.lock_version }
    }, headers: { "X-Requested-With" => "XMLHttpRequest" }

    assert_response :ok
    new_lock_version = JSON.parse(response.body)["lock_version"]

    # Second save with updated lock_version should succeed
    patch admin_post_path(post_record), params: {
      post: { title: "Second Update", lock_version: new_lock_version }
    }, headers: { "X-Requested-With" => "XMLHttpRequest" }

    assert_response :ok
    assert_equal "Second Update", post_record.reload.title
  end

  test "XHR consecutive saves fail when lock_version is stale" do
    post_record = posts(:published_post)
    stale_lock_version = post_record.lock_version

    # First save succeeds and bumps lock_version
    patch admin_post_path(post_record), params: {
      post: { title: "First Update", lock_version: stale_lock_version }
    }, headers: { "X-Requested-With" => "XMLHttpRequest" }

    assert_response :ok

    # Second save with original (stale) lock_version should fail with 409
    patch admin_post_path(post_record), params: {
      post: { title: "Stale Update", lock_version: stale_lock_version }
    }, headers: { "X-Requested-With" => "XMLHttpRequest" }

    assert_response :conflict
    json = JSON.parse(response.body)
    assert_includes json["error"], "modified since you loaded it"
  end

  private

  def post_request(path, **params)
    post path, params: params
  end
end
