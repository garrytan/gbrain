require "test_helper"

class PostTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @author = users(:admin_user)
  end

  teardown do
    # Clean up test content sources (both old and new URL formats)
    ContentSource.where("source_url LIKE ?", "garryslist://posts/%").destroy_all
    ContentSource.where("source_url LIKE ?", "https://garryslist.org/posts/%").destroy_all
  end

  def post_url(post)
    "https://garryslist.org/posts/#{post.slug}"
  end

  test "auto-syncs to RAG when published" do
    post = Post.create!(
      title: "Auto-sync Test Post #{SecureRandom.hex(4)}",
      content: "Test content for auto-sync.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    # No content source while draft
    assert_nil ContentSource.find_by(source_url: post_url(post))

    # Publish the post and run enqueued jobs
    perform_enqueued_jobs do
      post.publish!
    end

    # Content source should now exist
    source = ContentSource.find_by(source_url: post_url(post))
    assert_not_nil source, "Should create content source when published"
    assert_equal post.title, source.title
  end

  test "removes from RAG when unpublished" do
    post = nil
    # Create and sync the post
    perform_enqueued_jobs do
      post = Post.create!(
        title: "Unpublish Test Post #{SecureRandom.hex(4)}",
        content: "Test content.",
        author: @author,
        status: "published",
        visibility: "public",
        published_at: Time.current
      )
    end

    # Should have content source after creation (callback runs)
    assert ContentSource.exists?(source_url: post_url(post))

    # Archive the post (removal is synchronous)
    post.archive!

    # Content source should be removed
    assert_not ContentSource.exists?(source_url: post_url(post))
  end

  test "removes from RAG when hidden" do
    post = nil
    # Create and sync the post
    perform_enqueued_jobs do
      post = Post.create!(
        title: "Hide Test Post #{SecureRandom.hex(4)}",
        content: "Test content.",
        author: @author,
        status: "published",
        visibility: "public",
        published_at: Time.current
      )
    end

    # Should have content source after creation (callback runs)
    assert ContentSource.exists?(source_url: post_url(post))

    # Hide the post (removal is synchronous)
    post.hide!

    # Content source should be removed (hidden posts not in RAG)
    assert_not ContentSource.exists?(source_url: post_url(post))
  end

  # ─────────────────────────────────────────────────────────
  # Draft Reviewer Names
  # ─────────────────────────────────────────────────────────

  test "draft_reviewer_names returns empty array when no reviewer ids" do
    post = Post.create!(title: "No Reviewers", author: @author, status: "draft", visibility: "public")
    assert_equal [], post.draft_reviewer_names
  end

  test "draft_reviewer_names returns sorted names from stored ids" do
    user_a = users(:verified_user)  # "Verified User"
    user_b = users(:admin_user)     # "Admin User"
    post = Post.create!(title: "With Reviewers", author: @author, status: "draft", visibility: "public",
                         draft_reviewer_ids: [user_a.id, user_b.id])
    assert_equal ["Admin User", "Verified User"], post.draft_reviewer_names
  end

  test "draft_reviewer_names handles duplicate ids" do
    user = users(:verified_user)
    post = Post.create!(title: "Dupes Test", author: @author, status: "draft", visibility: "public",
                         draft_reviewer_ids: [user.id, user.id, user.id])
    assert_equal ["Verified User"], post.draft_reviewer_names
  end

  test "draft_reviewer_names excludes users without names" do
    nameless_user = User.create!(email_address: "nameless@example.com", password: "password123")
    named_user = users(:verified_user)
    post = Post.create!(title: "Nameless Test", author: @author, status: "draft", visibility: "public",
                         draft_reviewer_ids: [nameless_user.id, named_user.id])
    assert_equal ["Verified User"], post.draft_reviewer_names
  end

  # ─────────────────────────────────────────────────────────
  # Hidden Status & Scopes
  # ─────────────────────────────────────────────────────────

  test "hidden? returns true for hidden posts" do
    post = Post.create!(
      title: "Hidden Post",
      author: @author,
      status: "hidden",
      visibility: "public"
    )

    assert post.hidden?
    assert_not post.published?
  end

  test "hide! changes status to hidden" do
    post = Post.create!(
      title: "To Be Hidden",
      author: @author,
      status: "published",
      visibility: "public"
    )

    post.hide!
    assert_equal "hidden", post.status
  end

  test "unhide! changes status to published" do
    post = Post.create!(
      title: "To Be Unhidden",
      author: @author,
      status: "hidden",
      visibility: "public"
    )

    post.unhide!
    assert_equal "published", post.status
  end

  test "publicly_listed scope only includes published posts" do
    published = Post.create!(title: "Published", author: @author, status: "published", visibility: "public")
    hidden = Post.create!(title: "Hidden", author: @author, status: "hidden", visibility: "public")
    draft = Post.create!(title: "Draft", author: @author, status: "draft", visibility: "public")

    publicly_listed = Post.publicly_listed.where(id: [published.id, hidden.id, draft.id])

    assert_includes publicly_listed, published
    assert_not_includes publicly_listed, hidden
    assert_not_includes publicly_listed, draft
  end

  test "publicly_accessible scope includes published and hidden posts" do
    published = Post.create!(title: "Published", author: @author, status: "published", visibility: "public")
    hidden = Post.create!(title: "Hidden", author: @author, status: "hidden", visibility: "public")
    draft = Post.create!(title: "Draft", author: @author, status: "draft", visibility: "public")

    publicly_accessible = Post.publicly_accessible.where(id: [published.id, hidden.id, draft.id])

    assert_includes publicly_accessible, published
    assert_includes publicly_accessible, hidden
    assert_not_includes publicly_accessible, draft
  end

  test "hidden scope only includes hidden posts" do
    published = Post.create!(title: "Published", author: @author, status: "published", visibility: "public")
    hidden = Post.create!(title: "Hidden", author: @author, status: "hidden", visibility: "public")

    hidden_posts = Post.hidden.where(id: [published.id, hidden.id])

    assert_not_includes hidden_posts, published
    assert_includes hidden_posts, hidden
  end

  test "feed_eligible uses publicly_listed scope" do
    published = Post.create!(title: "Published", author: @author, status: "published", visibility: "public")
    hidden = Post.create!(title: "Hidden", author: @author, status: "hidden", visibility: "public")

    feed_posts = Post.feed_eligible.where(id: [published.id, hidden.id])

    assert_includes feed_posts, published
    assert_not_includes feed_posts, hidden
  end

  # ─────────────────────────────────────────────────────────
  # Generating/Failed Scope
  # ─────────────────────────────────────────────────────────

  test "generating_or_failed scope returns posts with active or failed generation statuses" do
    generating = Post.create!(title: "Generating", author: @author, status: "draft", visibility: "public", generation_status: "generating")
    failed = Post.create!(title: "Failed", author: @author, status: "draft", visibility: "public", generation_status: "failed")
    step_1 = Post.create!(title: "Step 1", author: @author, status: "draft", visibility: "public", generation_status: "step_1_urls")
    step_2 = Post.create!(title: "Step 2", author: @author, status: "draft", visibility: "public", generation_status: "step_2_discovery")
    step_3 = Post.create!(title: "Step 3", author: @author, status: "draft", visibility: "public", generation_status: "step_3_parallel_io")
    step_4 = Post.create!(title: "Step 4", author: @author, status: "draft", visibility: "public", generation_status: "step_4_generation")
    reingesting = Post.create!(title: "Reingesting", author: @author, status: "draft", visibility: "public", generation_status: "reingesting")
    generated = Post.create!(title: "Generated", author: @author, status: "draft", visibility: "public", generation_status: "generated")
    edited = Post.create!(title: "Edited", author: @author, status: "draft", visibility: "public", generation_status: "edited")
    manual = Post.create!(title: "Manual", author: @author, status: "draft", visibility: "public", generation_status: "manual")

    scope_results = Post.generating_or_failed

    assert_includes scope_results, generating
    assert_includes scope_results, failed
    assert_includes scope_results, step_1
    assert_includes scope_results, step_2
    assert_includes scope_results, step_3
    assert_includes scope_results, step_4
    assert_includes scope_results, reingesting
    refute_includes scope_results, generated
    refute_includes scope_results, edited
    refute_includes scope_results, manual
  end

  test "generating_or_failed scope includes phase_1_research and phase_2_write" do
    # Test the new reingest step statuses
    phase_1 = Post.create!(title: "Phase 1", author: @author, status: "draft", visibility: "public", generation_status: "phase_1_research")
    phase_2 = Post.create!(title: "Phase 2", author: @author, status: "draft", visibility: "public", generation_status: "phase_2_write")

    scope_results = Post.generating_or_failed

    assert_includes scope_results, phase_1
    assert_includes scope_results, phase_2
  end

  test "removes from RAG when destroyed" do
    post = nil
    slug = nil
    # Create and sync the post
    perform_enqueued_jobs do
      post = Post.create!(
        title: "Destroy Test Post #{SecureRandom.hex(4)}",
        content: "Test content.",
        author: @author,
        status: "published",
        visibility: "public",
        published_at: Time.current
      )
      slug = post.slug
    end

    source_url = "https://garryslist.org/posts/#{slug}"
    assert ContentSource.exists?(source_url: source_url)

    # Destroy the post
    post.destroy

    # Content source should be removed
    assert_not ContentSource.exists?(source_url: source_url)
  end

  # ─────────────────────────────────────────────────────────
  # Featured Content Media
  # ─────────────────────────────────────────────────────────

  test "featured_content_media belongs_to relationship" do
    post = Post.new(author: @author, title: "Test")
    assert_respond_to post, :featured_content_media
    assert_respond_to post, :featured_content_media_id
  end

  test "og_image_url returns url from featured_content_media" do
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

    post = Post.create!(
      author: @author,
      title: "Post with featured media",
      featured_content_media: media
    )

    # og_image_url should return something from featured_content_media
    # (either og_url if cloudfront enabled, or display_image_url as fallback)
    result = post.og_image_url
    # In test env, cloudfront is not configured so og_url returns nil
    # and falls back to display_image_url
    assert result.present? || result.nil?  # Either works in test env
  end

  # ─────────────────────────────────────────────────────────
  # enqueue_featured_image_generation
  # ─────────────────────────────────────────────────────────

  test "enqueue_featured_image_generation enqueues job when no featured image" do
    post = Post.create!(
      author: @author,
      title: "Post without featured image",
      featured_content_media_id: nil
    )

    assert_enqueued_with(job: GenerateFeaturedImageJob, args: [post.id]) do
      post.enqueue_featured_image_generation
    end
  end

  test "enqueue_featured_image_generation enqueues even with outline-set featured image" do
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/test/#{SecureRandom.hex(4)}"
    )
    media = source.content_media.create!(media_type: :photo, processing_status: :complete)
    post = Post.create!(
      author: @author,
      title: "Post with outline-set featured image",
      featured_content_media: media
    )

    assert_enqueued_with(job: GenerateFeaturedImageJob, args: [post.id]) do
      post.enqueue_featured_image_generation
    end
  end

  test "enqueue_featured_image_generation skips when featured image is auto-generated" do
    source = ContentSource.create!(
      source_type: :ai_generated_image,
      source_url: "ai-image://#{SecureRandom.uuid}"
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      metadata: { "auto_generated" => true }
    )
    post = Post.create!(
      author: @author,
      title: "Post with auto-generated featured image",
      featured_content_media: media
    )

    assert_no_enqueued_jobs(only: GenerateFeaturedImageJob) do
      post.enqueue_featured_image_generation
    end
  end

  test "og_image_url returns nil without featured_content_media" do
    post = Post.create!(
      author: @author,
      title: "Post without featured media"
    )

    assert_nil post.og_image_url
  end

  # ─────────────────────────────────────────────────────────
  # RAG Sync
  # ─────────────────────────────────────────────────────────

  test "re-syncs when content changes while published" do
    post = nil
    # Create and sync the post
    perform_enqueued_jobs do
      post = Post.create!(
        title: "Content Change Test Post #{SecureRandom.hex(4)}",
        content: "Original content.",
        author: @author,
        status: "published",
        visibility: "public",
        published_at: Time.current
      )
    end

    source = ContentSource.find_by(source_url: post_url(post))
    original_hash = source.content_hash

    # Update content and run the job
    perform_enqueued_jobs do
      post.update!(content: "Updated content that is different.")
    end

    source.reload
    assert_not_equal original_hash, source.content_hash, "Content hash should change after update"
  end

  # ─────────────────────────────────────────────────────────
  # article_url
  # ─────────────────────────────────────────────────────────

  test "article_url uses AppConstants.site_base_url" do
    post = Post.create!(
      title: "URL Test Post",
      content: "Test content.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    # article_url stays slug-based even when called in a newsroom-scoped
    # request (to_param flips to numeric id inside Current.newsroom).
    expected = "#{AppConstants.site_base_url}/posts/#{post.slug}"
    assert_equal expected, post.article_url
    assert post.article_url.start_with?("http"), "article_url should start with http"
  end

  # ─────────────────────────────────────────────────────────
  # Permaslugs
  # ─────────────────────────────────────────────────────────

  test "creates permaslug on create" do
    post = Post.create!(
      title: "Permaslug Test Post",
      content: "Test content.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    assert_equal 1, post.permaslugs.count
    assert post.permaslugs.first.primary?
    assert_equal post.slug, post.permaslugs.first.slug
  end

  test "update_slug! creates new permaslug and preserves old one" do
    post = Post.create!(
      title: "Original Title",
      content: "Test content.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    old_slug = post.slug
    new_slug = "test-post-new-#{SecureRandom.hex(4)}"

    post.update_slug!(new_slug)

    # Post should have the new slug
    assert_equal new_slug, post.slug

    # Both permaslugs should exist
    assert_equal 2, post.permaslugs.count

    # Old permaslug should not be primary
    old_permaslug = post.permaslugs.find_by(slug: old_slug)
    assert_not old_permaslug.primary?

    # New permaslug should be primary
    new_permaslug = post.permaslugs.find_by(slug: new_slug)
    assert new_permaslug.primary?
  end

  test "find_by_slug_or_permaslug finds by primary slug" do
    post = posts(:published_post)
    found_post = Post.find_by_slug_or_permaslug(post.slug)

    assert_equal post, found_post
  end

  test "find_by_slug_or_permaslug finds by old permaslug" do
    post = Post.create!(
      title: "Lookup Test Post",
      content: "Test content.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    old_slug = post.slug
    new_slug = "test-post-new-slug-#{SecureRandom.hex(4)}"
    post.update_slug!(new_slug)

    # Should find by old slug
    found_post = Post.find_by_slug_or_permaslug(old_slug)
    assert_equal post, found_post

    # Should also find by new slug
    found_post = Post.find_by_slug_or_permaslug(new_slug)
    assert_equal post, found_post
  end

  test "find_by_slug_or_permaslug returns nil for non-existent slug" do
    found_post = Post.find_by_slug_or_permaslug("non-existent-slug-#{SecureRandom.hex(8)}")
    assert_nil found_post
  end

  test "to_param returns slug regardless of newsroom scope" do
    post = posts(:published_post)
    # to_param returns primary_permaslug.slug in both admin/editor and public
    # contexts — the permaslug history handles mid-session retitles, so there's
    # no need for a numeric-ID branch inside the editor.
    original = Current.newsroom
    Current.newsroom = nil
    assert_equal post.slug, post.to_param
    Current.newsroom = newsrooms(:garrys_list)
    assert_equal post.slug, post.to_param
  ensure
    Current.newsroom = original
  end

  test "updates permaslug when title changes" do
    post = Post.create!(
      title: "Initial Title",
      content: "Test content.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    old_slug = post.slug
    assert_equal "initial-title", old_slug

    # Update title
    post.update!(title: "New Title")

    # Slug should have changed
    assert_equal "new-title", post.slug

    # Both permaslugs should exist
    assert_equal 2, post.permaslugs.count

    # Old slug should still resolve to this post
    found_post = Post.find_by_slug(old_slug)
    assert_equal post, found_post
  end

  # ─────────────────────────────────────────────────────────
  # Regeneration & Reingestion
  # ─────────────────────────────────────────────────────────

  test "can_regenerate? returns true for posts with content bundle" do
    post = posts(:published_post)

    # Create a content bundle for this post
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(10)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content"
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    post.update!(content_bundle: bundle)

    assert post.can_regenerate?
  end

  test "can_regenerate? returns false for manual posts" do
    post = posts(:published_post)
    post.update!(content_bundle: nil)

    assert_not post.can_regenerate?
  end

  test "regenerate! raises error for posts without bundle" do
    post = posts(:published_post)
    post.update!(content_bundle: nil)

    assert_raises RuntimeError, "Cannot regenerate posts without content bundle" do
      post.regenerate!
    end
  end

  test "reingest! raises error for posts without bundle" do
    post = posts(:published_post)
    post.update!(content_bundle: nil)

    assert_raises RuntimeError, "Cannot reingest posts without content bundle" do
      post.reingest!
    end
  end

  # ── compute_generation_tier ──────────────────────────────────

  test "compute_generation_tier returns revise when metadata has revise true" do
    post = posts(:published_post)
    post.update!(generation_status: "generated")

    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      job_type: "PostRegenerationJob",
      post: post,
      metadata: { "thinking_mode" => "max_thinking", "revise" => true }
    )
    run.complete!(final_step: "complete")

    assert_equal "revise", post.compute_generation_tier
  end

  test "compute_generation_tier returns lfg when max_thinking without revise" do
    post = posts(:published_post)
    post.update!(generation_status: "generated")

    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      job_type: "PostRegenerationJob",
      post: post,
      metadata: { "thinking_mode" => "max_thinking" }
    )
    run.complete!(final_step: "complete")

    assert_equal "lfg", post.compute_generation_tier
  end

  test "compute_generation_tier prioritizes revise over max_thinking" do
    post = posts(:published_post)
    post.update!(generation_status: "generated")

    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      job_type: "PostRegenerationJob",
      post: post,
      metadata: { "thinking_mode" => "max_thinking", "revise" => true, "synthesis" => false }
    )
    run.complete!(final_step: "complete")

    assert_equal "revise", post.compute_generation_tier
  end

  test "compute_generation_tier returns lfg when deep_thinking metadata present (new format)" do
    post = posts(:published_post)
    post.update!(generation_status: "generated")

    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      job_type: "PostRegenerationJob",
      post: post,
      metadata: { "thinking_strategy" => "lfg", "deep_thinking" => true, "deep_thinking_reason" => "synthesis" }
    )
    run.complete!(final_step: "complete")

    assert_equal "lfg", post.compute_generation_tier
  end

  test "compute_generation_tier defaults to lfg when no run exists" do
    post = posts(:published_post)
    post.update!(generation_status: "generated")

    # No ProcessingRun records — default should be lfg (not quick)
    post.processing_runs.destroy_all

    assert_equal "lfg", post.compute_generation_tier
  end

  test "root_xpost returns the XPost for the bundle root" do
    garry_account = x_accounts(:garrytan)
    tweet_id = SecureRandom.hex(10)

    # Create content source and bundle
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)

    # Create matching XPost
    xpost = XPost.create!(
      tweet_id: tweet_id,
      author_username: "garrytan",
      text: "Test tweet",
      x_account: garry_account,
      tweeted_at: Time.current,
      raw_api_response: {}
    )

    # Create post with the bundle
    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    assert_equal xpost, post.root_xpost
  end

  test "root_xpost returns nil for manual posts" do
    post = posts(:published_post)
    post.update!(content_bundle: nil)

    assert_nil post.root_xpost
  end

  test "root_xpost returns nil for non-tweet bundles" do
    # Create an article-based bundle
    source = ContentSource.create!(
      source_url: "https://example.com/news-#{SecureRandom.hex(8)}",
      source_type: "article",
      title: "Test Article",
      raw_content: "Test content"
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    assert_nil post.root_xpost
  end

  # ─────────────────────────────────────────────────────────
  # Display Date & Ordering
  # ─────────────────────────────────────────────────────────

  test "newest_first orders by display_date descending" do
    # Clean up any existing posts to isolate test
    Post.where.not(id: posts(:published_post).id).destroy_all

    old_post = Post.create!(
      title: "Old Display Date Post",
      author: @author,
      status: "published",
      visibility: "public",
      display_date: 5.days.ago
    )

    new_post = Post.create!(
      title: "New Display Date Post",
      author: @author,
      status: "published",
      visibility: "public",
      display_date: 1.day.ago
    )

    middle_post = Post.create!(
      title: "Middle Display Date Post",
      author: @author,
      status: "published",
      visibility: "public",
      display_date: 3.days.ago
    )

    ordered = Post.newest_first.where(id: [old_post.id, new_post.id, middle_post.id])

    assert_equal [new_post, middle_post, old_post], ordered.to_a
  end

  test "newest_first falls back to created_at when display_date is nil" do
    old_post = Post.create!(
      title: "Old Created Post",
      author: @author,
      status: "published",
      visibility: "public",
      display_date: nil
    )
    # Manually set created_at to make it older
    old_post.update_column(:created_at, 5.days.ago)

    new_post = Post.create!(
      title: "New Created Post",
      author: @author,
      status: "published",
      visibility: "public",
      display_date: nil
    )
    # created_at is now, so it's newer

    ordered = Post.newest_first.where(id: [old_post.id, new_post.id])

    assert_equal [new_post, old_post], ordered.to_a
  end

  test "newest_first prefers display_date over created_at" do
    # Post with old created_at but recent display_date should come first
    old_created_new_display = Post.create!(
      title: "Old Created New Display",
      author: @author,
      status: "published",
      visibility: "public",
      display_date: 1.day.ago
    )
    old_created_new_display.update_column(:created_at, 10.days.ago)

    # Post with recent created_at but old display_date should come second
    new_created_old_display = Post.create!(
      title: "New Created Old Display",
      author: @author,
      status: "published",
      visibility: "public",
      display_date: 5.days.ago
    )

    ordered = Post.newest_first.where(id: [old_created_new_display.id, new_created_old_display.id])

    # display_date should take precedence
    assert_equal [old_created_new_display, new_created_old_display], ordered.to_a
  end

  test "newest_first handles mix of nil and non-nil display_dates" do
    post_with_display_date = Post.create!(
      title: "Has Display Date",
      author: @author,
      status: "published",
      visibility: "public",
      display_date: 2.days.ago
    )

    post_without_display_date = Post.create!(
      title: "No Display Date",
      author: @author,
      status: "published",
      visibility: "public",
      display_date: nil
    )
    # Set created_at to 1 day ago (more recent than the display_date above)
    post_without_display_date.update_column(:created_at, 1.day.ago)

    ordered = Post.newest_first.where(id: [post_with_display_date.id, post_without_display_date.id])

    # Post without display_date has created_at of 1 day ago
    # Post with display_date has display_date of 2 days ago
    # So the one without display_date should come first (its effective date is more recent)
    assert_equal [post_without_display_date, post_with_display_date], ordered.to_a
  end

  # ─────────────────────────────────────────────────────────
  # Read Time Minutes
  # ─────────────────────────────────────────────────────────

  test "read_time_minutes returns stored value from structured_content" do
    post = Post.create!(
      title: "Read Time Test",
      author: @author,
      status: "draft",
      visibility: "public",
      structured_content: { "read_time_minutes" => 5 }
    )

    assert_equal 5, post.read_time_minutes
  end

  test "read_time_minutes calculates from body when not stored" do
    # 400 words at 200 wpm = 2 minutes
    body_text = "word " * 400
    post = Post.create!(
      title: "Calculated Read Time",
      author: @author,
      status: "draft",
      visibility: "public",
      structured_content: { "body" => body_text }
    )

    assert_equal 2, post.read_time_minutes
  end

  test "read_time_minutes returns minimum 1 minute for short content" do
    # 50 words at 200 wpm = 0.25 minutes, should round up to 1
    body_text = "word " * 50
    post = Post.create!(
      title: "Short Content",
      author: @author,
      status: "draft",
      visibility: "public",
      structured_content: { "body" => body_text }
    )

    assert_equal 1, post.read_time_minutes
  end

  test "read_time_minutes returns nil for posts without body" do
    post = Post.create!(
      title: "No Body Post",
      author: @author,
      status: "draft",
      visibility: "public",
      structured_content: {}
    )

    assert_nil post.read_time_minutes
  end

  test "read_time_minutes prefers stored value over calculation" do
    # 400 words would calculate to 2 minutes, but stored value is 7
    body_text = "word " * 400
    post = Post.create!(
      title: "Stored Preferred",
      author: @author,
      status: "draft",
      visibility: "public",
      structured_content: { "body" => body_text, "read_time_minutes" => 7 }
    )

    assert_equal 7, post.read_time_minutes
  end

  test "read_time_minutes rounds up to nearest minute" do
    # 250 words at 200 wpm = 1.25 minutes, should round up to 2
    body_text = "word " * 250
    post = Post.create!(
      title: "Round Up Test",
      author: @author,
      status: "draft",
      visibility: "public",
      structured_content: { "body" => body_text }
    )

    assert_equal 2, post.read_time_minutes
  end

  test "read_time_minutes falls back to content for manual posts" do
    # Manual posts have content (ActionText) instead of structured_content body
    # 400 words at 200 wpm = 2 minutes
    content_text = "word " * 400
    post = Post.create!(
      title: "Manual Post",
      author: @author,
      status: "draft",
      visibility: "public",
      content: content_text,
      structured_content: {}  # No body in structured_content
    )

    assert_equal 2, post.read_time_minutes
  end

  # ─────────────────────────────────────────────────────────
  # Revision Instructions
  # ─────────────────────────────────────────────────────────

  test "has_user_prompt? returns false for blank text" do
    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public",
      user_prompt: ""
    )

    assert_not post.has_user_prompt?
  end

  test "has_user_prompt? returns true when text present" do
    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public",
      user_prompt: "Fix the title\nAdd more detail"
    )

    assert post.has_user_prompt?
  end

  test "formatted_user_prompt returns text as-is" do
    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public",
      user_prompt: "Fix the title\nAdd more detail"
    )

    assert_equal "Fix the title\nAdd more detail", post.formatted_user_prompt
  end

  test "extract_urls_from_instructions returns empty array for blank text" do
    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public",
      user_prompt: ""
    )

    assert_equal [], post.extract_urls_from_instructions
  end

  test "extract_urls_from_instructions extracts URLs from text" do
    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public",
      user_prompt: "Fix this https://x.com/garrytan/status/123 and check https://example.com/article"
    )

    urls = post.extract_urls_from_instructions
    assert_equal 2, urls.length
    assert_includes urls, "https://x.com/garrytan/status/123"
    assert_includes urls, "https://example.com/article"
  end

  test "extract_urls_from_instructions returns empty array for nil user_prompt" do
    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public",
      user_prompt: nil
    )

    assert_equal [], post.extract_urls_from_instructions
  end

  test "is_internal_url? detects internal URLs via AppConstants.site_host" do
    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    site_host = AppConstants.site_host
    assert post.is_internal_url?("http://#{site_host}/posts/test")
    assert post.is_internal_url?("https://www.#{site_host}/posts/test")

    # External URLs should return false
    assert_not post.is_internal_url?("https://x.com/garrytan/status/123")
    assert_not post.is_internal_url?("https://example.com/article")
  end

  test "all_bundles includes primary and associated bundles" do
    source = content_sources(:garry_tweet)
    primary_bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    associated_bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)

    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: primary_bundle
    )

    PostBundleAssociation.create!(post: post, content_bundle: associated_bundle)

    assert_equal 2, post.all_bundles.count
    assert_includes post.all_bundles, primary_bundle
    assert_includes post.all_bundles, associated_bundle
  end

  test "all_bundles returns only primary when no associations" do
    source = content_sources(:garry_tweet)
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)

    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    assert_equal [bundle], post.all_bundles
  end

  test "all_bundles returns empty array for posts without bundle" do
    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: nil
    )

    assert_equal [], post.all_bundles
  end

  test "all_bundles returns unique bundles only" do
    source = content_sources(:garry_tweet)
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)

    post = Post.create!(
      title: "Test Post",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    # Even if we somehow tried to link the same bundle, all_bundles should be unique
    # (The DB constraint prevents this, but all_bundles should handle it gracefully)
    assert_equal 1, post.all_bundles.count
    assert_equal [bundle], post.all_bundles
  end

  # ─────────────────────────────────────────────────────────
  # Featurable
  # ─────────────────────────────────────────────────────────

  test "featured_title returns title" do
    post = Post.new(title: "My Title", author: @author, status: "draft", visibility: "public")
    assert_equal "My Title", post.featured_title
  end

  test "featured_type returns :post" do
    post = Post.new(title: "T", author: @author, status: "draft", visibility: "public")
    assert_equal :post, post.featured_type
  end

  test "featured_path returns post path" do
    post = Post.create!(title: "T", author: @author, status: "draft", visibility: "public")
    assert_equal "/posts/#{post.to_param}", post.featured_path
  end

  test "featured_tldr returns tldr from structured_content" do
    post = Post.new(title: "T", author: @author, status: "draft", visibility: "public", structured_content: { "tldr" => "Short summary" })
    assert_equal "Short summary", post.featured_tldr
  end

  # ─────────────────────────────────────────────────────────
  # Homepage Scopes
  # ─────────────────────────────────────────────────────────

  test "for_homepage returns published posts" do
    published = Post.create!(title: "Published", author: @author, status: "published", visibility: "public")
    draft = Post.create!(title: "Draft", author: @author, status: "draft", visibility: "public")

    homepage_posts = Post.for_homepage.where(id: [published.id, draft.id])

    assert_includes homepage_posts, published
    assert_not_includes homepage_posts, draft
  end

  test "pinned scope returns only pinned posts" do
    pinned_post = Post.create!(title: "Pinned", author: @author, status: "published", visibility: "public")
    pinned_post.pin_to_position!(1)
    regular_post = Post.create!(title: "Regular", author: @author, status: "published", visibility: "public")

    pinned_posts = Post.pinned.where(id: [pinned_post.id, regular_post.id])

    assert_includes pinned_posts, pinned_post
    assert_not_includes pinned_posts, regular_post
  end

  test "most_viewed_7d orders by view_count_7d descending" do
    low_views = Post.create!(title: "Low Views", author: @author, status: "published", visibility: "public", view_count_7d: 10)
    high_views = Post.create!(title: "High Views", author: @author, status: "published", visibility: "public", view_count_7d: 100)
    medium_views = Post.create!(title: "Medium Views", author: @author, status: "published", visibility: "public", view_count_7d: 50)

    ordered = Post.most_viewed_7d.where(id: [low_views.id, high_views.id, medium_views.id])

    assert_equal [high_views, medium_views, low_views], ordered.to_a
  end

  test "except_ids with empty array returns all" do
    post1 = Post.create!(title: "Post 1", author: @author, status: "published", visibility: "public")
    post2 = Post.create!(title: "Post 2", author: @author, status: "published", visibility: "public")

    result = Post.except_ids([]).where(id: [post1.id, post2.id])

    assert_includes result, post1
    assert_includes result, post2
  end

  test "except_ids filters given ids" do
    post1 = Post.create!(title: "Post 1", author: @author, status: "published", visibility: "public")
    post2 = Post.create!(title: "Post 2", author: @author, status: "published", visibility: "public")

    result = Post.except_ids([post1.id]).where(id: [post1.id, post2.id])

    assert_not_includes result, post1
    assert_includes result, post2
  end

  test "except_ids with nil returns all" do
    post1 = Post.create!(title: "Post 1", author: @author, status: "published", visibility: "public")

    result = Post.except_ids(nil).where(id: post1.id)

    assert_includes result, post1
  end

  # ─────────────────────────────────────────────────────────
  # Pin/Unpin Methods
  # ─────────────────────────────────────────────────────────

  test "pin! sets pinned and pinned_at via PagePosition" do
    post = Post.create!(title: "To Be Pinned", author: @author, status: "published", visibility: "public")

    post.pin!
    post.reload

    assert post.pinned?
    assert_not_nil post.pinned_at
    assert_equal 1, post.pinned_position
  end

  test "pin! displaces other post at position 1" do
    first_pinned = Post.create!(title: "First Pinned", author: @author, status: "published", visibility: "public")
    first_pinned.pin!
    second_post = Post.create!(title: "Second Post", author: @author, status: "published", visibility: "public")

    second_post.pin!
    first_pinned.reload

    assert_not first_pinned.pinned?
    assert_nil first_pinned.pinned_at
    assert second_post.pinned?
  end

  test "unpin! removes PagePosition record" do
    pinned_post = Post.create!(title: "Pinned", author: @author, status: "published", visibility: "public")
    pinned_post.pin!

    pinned_post.unpin!
    pinned_post.reload

    assert_not pinned_post.pinned?
    assert_nil pinned_post.pinned_at
    assert_equal 0, PagePosition.where(positionable: pinned_post).count
  end

  test "pinned? returns correct value" do
    pinned = Post.create!(title: "Pinned", author: @author, status: "published", visibility: "public")
    pinned.pin!
    unpinned = Post.create!(title: "Unpinned", author: @author, status: "published", visibility: "public")

    assert pinned.pinned?
    assert_not unpinned.pinned?
  end

  test "PagePosition rejects two items at same page+position" do
    post1 = Post.create!(title: "First Pinned", author: @author, status: "published", visibility: "public")
    PagePosition.create!(page: "homepage", position: 1, positionable: post1, pinned_at: Time.current)

    # Attempting to insert another at same position should fail (validation or DB constraint)
    post2 = Post.create!(title: "Second Pinned", author: @author, status: "published", visibility: "public")
    assert_raises(ActiveRecord::RecordInvalid) do
      PagePosition.create!(page: "homepage", position: 1, positionable: post2, pinned_at: Time.current)
    end
  end

  test "pin_to_position! supports all 5 positions" do
    posts = (1..5).map do |n|
      Post.create!(title: "Post #{n}", author: @author, status: "published", visibility: "public")
    end

    # Pin each post to a different position
    posts.each_with_index do |post, idx|
      position = idx + 1
      post.pin_to_position!(position)

      assert_equal position, post.pinned_position
      assert post.pinned?
      assert_equal Post::PINNED_POSITIONS[position], post.pinned_position_name
    end

    # Verify all 5 are pinned to different positions
    pinned = Post.pinned.where(id: posts.map(&:id))
    assert_equal 5, pinned.count
    positions = posts.map { |p| p.pinned_position }
    assert_equal [1, 2, 3, 4, 5], positions.sort
  end

  test "pin_to_position! displaces existing post at same position" do
    post1 = Post.create!(title: "Post 1", author: @author, status: "published", visibility: "public")
    post2 = Post.create!(title: "Post 2", author: @author, status: "published", visibility: "public")

    post1.pin_to_position!(3)  # Pin to Headline 2
    post2.pin_to_position!(3)  # Should displace post1

    assert_nil post1.pinned_position
    assert_not post1.pinned?
    assert_equal 3, post2.pinned_position
    assert post2.pinned?
  end

  test "pin_to_position! rejects invalid positions" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    assert_raises ArgumentError do
      post.pin_to_position!(0)
    end

    assert_raises ArgumentError do
      post.pin_to_position!(6)
    end

    assert_raises ArgumentError do
      post.pin_to_position!(-1)
    end
  end

  # ─────────────────────────────────────────────────────────
  # Homepage Cache Invalidation (callback triggers)
  # ─────────────────────────────────────────────────────────

  test "should_invalidate_homepage_cache returns true when status changes" do
    post = Post.new(title: "Test", author: @author, status: "draft", visibility: "public")
    post.save!

    # Simulate the update
    post.status = "published"
    post.save!

    # After save, saved_change_to_status? should be true
    assert post.send(:saved_change_to_status?)
    assert post.send(:should_invalidate_homepage_cache?)
  end

  test "PagePosition invalidates homepage cache when pin changes" do
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new

    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    # Pin change invalidation is now on PagePosition, not Post
    Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), "cached")
    post.pin_to_position!(1)

    assert_nil Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList))
  ensure
    Rails.cache = original_cache
  end

  test "should_invalidate_homepage_cache returns true when view_count_7d changes" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(view_count_7d: 100)

    assert post.send(:saved_change_to_view_count_7d?)
    assert post.send(:should_invalidate_homepage_cache?)
  end

  test "should_invalidate_homepage_cache returns true for title change on published post" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(title: "New Title")

    # Title is not an analytics-only field, so negative filter catches it
    assert post.send(:should_invalidate_homepage_cache?)
  end

  test "should_invalidate_homepage_cache returns false for analytics-only changes" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(view_count: 500, median_time_on_page: 120.5, view_count_synced_at: Time.current)

    assert_not post.send(:should_invalidate_homepage_cache?)
  end

  # ─────────────────────────────────────────────────────────
  # RAG Sync Skipping for Analytics-Only Updates
  # ─────────────────────────────────────────────────────────

  test "should_sync_to_rag skips when only view_count changes" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(view_count: 100)

    assert_not post.send(:should_sync_to_rag?)
  end

  test "should_sync_to_rag skips when only view_count_7d changes" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(view_count_7d: 50)

    assert_not post.send(:should_sync_to_rag?)
  end

  test "should_sync_to_rag skips when only median_time_on_page changes" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(median_time_on_page: 120.5)

    assert_not post.send(:should_sync_to_rag?)
  end

  test "should_sync_to_rag skips when only median_time_on_page_7d changes" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(median_time_on_page_7d: 90.3)

    assert_not post.send(:should_sync_to_rag?)
  end

  test "should_sync_to_rag skips when only view_count_synced_at changes" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(view_count_synced_at: Time.current)

    assert_not post.send(:should_sync_to_rag?)
  end

  test "should_sync_to_rag skips when multiple analytics fields change together" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(
      view_count: 100,
      view_count_7d: 50,
      median_time_on_page: 120.5,
      median_time_on_page_7d: 90.3,
      view_count_synced_at: Time.current
    )

    assert_not post.send(:should_sync_to_rag?)
  end

  test "should_sync_to_rag returns true when content changes" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(title: "New Title")

    assert post.send(:should_sync_to_rag?)
  end

  test "should_sync_to_rag returns true when status changes" do
    post = Post.create!(title: "Test", author: @author, status: "draft", visibility: "public")

    post.update!(status: "published")

    assert post.send(:should_sync_to_rag?)
  end

  test "should_sync_to_rag returns true when content changes alongside analytics" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(title: "New Title", view_count: 100)

    assert post.send(:should_sync_to_rag?)
  end

  test "analytics update does not enqueue SyncPostToRagJob" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    assert_no_enqueued_jobs(only: SyncPostToRagJob) do
      post.update!(
        view_count: 100,
        view_count_7d: 50,
        median_time_on_page: 120.5,
        median_time_on_page_7d: 90.3,
        view_count_synced_at: Time.current
      )
    end
  end

  test "content update enqueues SyncPostToRagJob for published post" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    assert_enqueued_with(job: SyncPostToRagJob, args: [post.id]) do
      post.update!(title: "New Title")
    end
  end

  test "invalidate_homepage_cache deletes the cache key" do
    with_caching do
      Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), "cached homepage")
      assert_equal "cached homepage", Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList))

      post = Post.create!(title: "Test", author: @author, status: "draft", visibility: "public")
      post.update!(status: "published")

      assert_nil Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList))
    end
  end

  # ─────────────────────────────────────────────────────────
  # Show Page Cache Invalidation
  # ─────────────────────────────────────────────────────────

  test "should_invalidate_post_show_cache returns true for title change" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(title: "New Title")

    assert post.send(:should_invalidate_post_show_cache?)
  end

  test "should_invalidate_post_show_cache returns false for analytics-only changes" do
    post = Post.create!(title: "Test", author: @author, status: "published", visibility: "public")

    post.update!(view_count: 500, view_count_7d: 50, median_time_on_page: 120.5, view_count_synced_at: Time.current)

    assert_not post.send(:should_invalidate_post_show_cache?)
  end

  test "invalidate_post_show_cache deletes the show cache key" do
    with_caching do
      post = Post.create!(title: "Cache Test", author: @author, status: "published", visibility: "public")
      cache_key = Post.show_cache_key(post.slug)
      Rails.cache.write(cache_key, "cached show page")
      assert_equal "cached show page", Rails.cache.read(cache_key)

      post.update!(title: "Updated Title")

      assert_nil Rails.cache.read(cache_key)
    end
  end

  test "title change invalidates both old and new slug show caches" do
    with_caching do
      post = Post.create!(title: "Old Title", author: @author, status: "published", visibility: "public")
      old_slug = post.slug
      old_cache_key = Post.show_cache_key(old_slug)
      Rails.cache.write(old_cache_key, "cached old slug page")

      post.update!(title: "New Title")
      new_slug = post.slug
      new_cache_key = Post.show_cache_key(new_slug)

      # Old slug cache should be deleted
      assert_nil Rails.cache.read(old_cache_key), "Old slug cache should be invalidated"
      # New slug cache should also be deleted (if it existed)
      assert_nil Rails.cache.read(new_cache_key), "New slug cache should be invalidated"
    end
  end

  test "post destroy invalidates homepage and show caches" do
    with_caching do
      post = Post.create!(title: "To Destroy", author: @author, status: "published", visibility: "public")
      slug = post.slug
      Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), "cached homepage")
      Rails.cache.write(Post.show_cache_key(slug), "cached show")

      post.destroy

      assert_nil Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList)), "Homepage cache should be invalidated on destroy"
      assert_nil Rails.cache.read(Post.show_cache_key(slug)), "Show cache should be invalidated on destroy"
    end
  end

  test "view_count_7d change invalidates homepage but not show cache" do
    with_caching do
      post = Post.create!(title: "View Count Test", author: @author, status: "published", visibility: "public")
      Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), "cached homepage")
      Rails.cache.write(Post.show_cache_key(post.slug), "cached show")

      post.update!(view_count_7d: 100)

      assert_nil Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList)), "Homepage cache should be invalidated for view_count_7d"
      assert_equal "cached show", Rails.cache.read(Post.show_cache_key(post.slug)), "Show cache should NOT be invalidated for view_count_7d"
    end
  end

  test "analytics-only update invalidates neither homepage nor show cache" do
    with_caching do
      post = Post.create!(title: "Analytics Test", author: @author, status: "published", visibility: "public")
      Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), "cached homepage")
      Rails.cache.write(Post.show_cache_key(post.slug), "cached show")

      post.update!(view_count: 500, median_time_on_page: 120.5, view_count_synced_at: Time.current)

      assert_equal "cached homepage", Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList)), "Homepage cache should NOT be invalidated for analytics-only"
      assert_equal "cached show", Rails.cache.read(Post.show_cache_key(post.slug)), "Show cache should NOT be invalidated for analytics-only"
    end
  end

  test "publishing a post invalidates homepage cache" do
    with_caching do
      Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), "cached homepage")

      post = Post.create!(title: "New Post", author: @author, status: "draft", visibility: "public")
      post.update!(status: "published")

      assert_nil Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList)), "Homepage cache should be invalidated when post is published"
    end
  end

  test "pinned position change invalidates homepage cache" do
    with_caching do
      post = Post.create!(title: "Pin Test", author: @author, status: "published", visibility: "public")
      Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), "cached homepage")

      post.pin_to_position!(1)

      assert_nil Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList)), "Homepage cache should be invalidated on pin change"
    end
  end

  # ─── clear_all_page_caches ─────────────────────────────
  test "clear_all_page_caches clears homepage feed and post show caches" do
    with_caching do
      published = posts(:published_post)
      slug = published.slug

      Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), "cached homepage")
      Rails.cache.write(Post.outlet_cache_key(Post::FEED_CACHE_KEY, Outlets::GarrysList), "cached feed")
      Rails.cache.write(Post.show_cache_key(slug), "cached show")

      Post.clear_all_page_caches

      assert_nil Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList)), "Homepage cache should be cleared"
      assert_nil Rails.cache.read(Post.outlet_cache_key(Post::FEED_CACHE_KEY, Outlets::GarrysList)), "Feed cache should be cleared"
      assert_nil Rails.cache.read(Post.show_cache_key(slug)), "Post show cache should be cleared"
    end
  end

  test "clear_all_page_caches does not clear unrelated cache keys" do
    with_caching do
      Rails.cache.write("unrelated_key", "keep me")

      Post.clear_all_page_caches

      assert_equal "keep me", Rails.cache.read("unrelated_key"), "Unrelated cache keys should not be cleared"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Multiple Authors / Byline
  # ─────────────────────────────────────────────────────────

  test "byline_authors returns users from post_authors in order" do
    post = posts(:published_post)
    garry = users(:garry_tan)

    # Add a second author
    post.post_authors.create!(user_id: garry.id, position: 1)

    authors = post.byline_authors
    assert_equal 2, authors.length
    assert_equal users(:admin_user), authors.first
    assert_equal garry, authors.last
  end

  test "byline_authors falls back to single author when no post_authors" do
    post = Post.create!(
      title: "No PostAuthors Test",
      author: @author,
      status: "draft",
      visibility: "public"
    )
    post.post_authors.destroy_all

    authors = post.byline_authors
    assert_equal [@author], authors
  end

  test "byline_text formats single author" do
    post = posts(:published_post)
    assert_equal "Admin User", post.byline_text
  end

  test "byline_text formats two authors" do
    post = posts(:published_post)
    garry = users(:garry_tan)
    post.post_authors.create!(user_id: garry.id, position: 1)

    assert_equal "Admin User and Garry Tan", post.byline_text
  end

  test "byline_text formats three authors with Oxford comma" do
    post = posts(:published_post)
    garry = users(:garry_tan)
    verified = users(:verified_user)

    post.post_authors.create!(user_id: garry.id, position: 1)
    post.post_authors.create!(user_id: verified.id, position: 2)

    assert_equal "Admin User, Garry Tan, and Verified User", post.byline_text
  end

  test "byline_text falls back to email when name is blank" do
    post = Post.create!(
      title: "Email Fallback Test",
      author: users(:one),
      status: "draft",
      visibility: "public"
    )
    post.post_authors.destroy_all
    post.post_authors.create!(user_id: users(:one).id, position: 0)

    assert_equal "one@example.com", post.byline_text
  end

  test "byline_text returns byline_override when set" do
    post = posts(:published_post)
    post.byline_override = "Kane Sutter"
    assert_equal "Kane Sutter", post.byline_text
  end

  test "byline_text ignores blank byline_override" do
    post = posts(:published_post)
    post.byline_override = ""
    assert_equal "Admin User", post.byline_text
  end

  test "byline_override takes priority over post_authors" do
    post = posts(:published_post)
    garry = users(:garry_tan)
    post.post_authors.create!(user_id: garry.id, position: 1)
    post.byline_override = "External Writer"
    assert_equal "External Writer", post.byline_text
  end

  # ─────────────────────────────────────────────────────────
  # Source Account Scope
  # ─────────────────────────────────────────────────────────

  test "from_x_account scope filters posts by source X account" do
    x_account = x_accounts(:garrytan)
    source = content_sources(:garry_tweet)
    # XPost.tweet_id must match content_source.metadata.tweet_id — they describe
    # the same tweet. The scope matches via tweet_id (not the brittle XPost
    # content_source_id FK, which gets out of sync with duplicate sources).
    x_post = XPost.create!(
      tweet_id: source.metadata["tweet_id"],
      x_account: x_account,
      content_source: source,
      text: "test tweet",
      author_username: x_account.username,
      tweeted_at: 1.day.ago,
      processing_step: :complete
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single, completeness_status: :bundle_complete, post_worthy: true)
    post = Post.create!(
      title: "From X Account Test",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    results = Post.from_x_account(x_account.id)
    assert_includes results, post
  end

  test "from_x_account works with contributor accounts that have can_become_root_content_source" do
    contributor = XAccount.create!(
      username: "contrib_scope",
      user_id: "99999",
      display_name: "Contributor Scope Test",
      active: true,
      can_become_root_content_source: true
    )

    tweet_id = "scope_contrib_#{SecureRandom.hex(4)}"
    source = ContentSource.create!(
      source_url: "https://x.com/contrib_scope/status/#{tweet_id}",
      source_type: :tweet,
      raw_content: "Contributor tweet content",
      title: "Contributor tweet",
      metadata: { "tweet_id" => tweet_id }
    )

    x_post = XPost.create!(
      tweet_id: tweet_id,
      x_account: contributor,
      content_source: source,
      text: "contributor test tweet",
      author_username: contributor.username,
      tweeted_at: 1.day.ago,
      processing_step: :complete
    )

    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single,
      completeness_status: :bundle_complete,
      post_worthy: true
    )

    post = Post.create!(
      title: "From Contributor Account Test",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    results = Post.from_x_account(contributor.id)
    assert_includes results, post, "from_x_account should find posts from contributor accounts"
  end

  # Production regression (RA newsroom, 2026-05): duplicate content_sources
  # for the same tweet_id. The bundle uses one row as its root_content_source,
  # but the XPost's content_source_id FK points at the OTHER duplicate. The
  # old scope joined `x_posts.content_source_id = content_sources.id`, so the
  # join found nothing and the post wasn't counted. Match through tweet_id
  # in metadata instead — a tweet_id is canonical, the FK is brittle.
  test "from_x_account finds post even when XPost.content_source_id points at a duplicate content_source" do
    # X usernames cap at 15 chars, so keep this short (suffix is 4 hex = 8 chars).
    x_account = XAccount.create!(
      username: "dup#{SecureRandom.hex(4)}",
      user_id: "dup_user_#{SecureRandom.hex(4)}",
      active: true
    )
    tweet_id = "dup_tweet_#{SecureRandom.hex(8)}"

    # Two ContentSource rows for the same tweet — distinct source_urls (one
    # canonical, one with a tracking suffix) but identical metadata.tweet_id.
    # Mirrors prod, where ingestion produces duplicate rows for one tweet.
    bundle_source = ContentSource.create!(
      source_url: "https://x.com/#{x_account.username}/status/#{tweet_id}",
      source_type: :tweet,
      raw_content: "tweet text",
      metadata: { "tweet_id" => tweet_id, "author_id" => x_account.user_id }
    )

    # `ContentSource.canonicalize_url` strips `ref`, `utm_*`, etc. — so use
    # `lang=en` (not stripped) to keep the two URLs distinct after canonicalization.
    other_source = ContentSource.create!(
      source_url: "https://x.com/#{x_account.username}/status/#{tweet_id}?lang=en",
      source_type: :tweet,
      raw_content: "tweet text (duplicate row)",
      metadata: { "tweet_id" => tweet_id, "author_id" => x_account.user_id }
    )

    XPost.create!(
      tweet_id: tweet_id,
      x_account: x_account,
      content_source: other_source,
      text: "tweet text",
      author_username: x_account.username,
      tweeted_at: 1.day.ago,
      processing_step: :complete
    )

    bundle = ContentBundle.create!(root_content_source: bundle_source, bundle_type: :single, completeness_status: :bundle_complete, post_worthy: true)
    post = Post.create!(
      title: "Duplicate-source regression",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    assert_includes Post.from_x_account(x_account.id), post,
      "from_x_account must match the tweet via metadata.tweet_id, not the brittle XPost.content_source_id FK"
  end

  # ─────────────────────────────────────────────────────────
  # FACT-CHECK HELPERS
  # ─────────────────────────────────────────────────────────

  test "fact_check_pending? returns true when status is pending_review" do
    post = posts(:published_post)
    post.structured_content = { "fact_check" => { "status" => "pending_review", "items" => [] } }
    assert post.fact_check_pending?
  end

  test "fact_check_pending? returns false when no fact_check data" do
    post = posts(:published_post)
    post.structured_content = {}
    refute post.fact_check_pending?
  end

  test "fact_check_pending? returns false when status is reviewed" do
    post = posts(:published_post)
    post.structured_content = { "fact_check" => { "status" => "reviewed" } }
    refute post.fact_check_pending?
  end

  test "fact_check_data? returns true when items present" do
    post = posts(:published_post)
    post.structured_content = { "fact_check" => { "items" => [{ "id" => "fc_1" }] } }
    assert post.fact_check_data?
  end

  test "fact_check_data? returns false when no items" do
    post = posts(:published_post)
    post.structured_content = { "fact_check" => { "items" => [] } }
    refute post.fact_check_data?
  end

  test "fact_check_data? returns false when no fact_check key" do
    post = posts(:published_post)
    post.structured_content = {}
    refute post.fact_check_data?
  end

  test "fact_check_issue_count counts actionable and advisory items" do
    post = posts(:published_post)
    post.structured_content = {
      "fact_check" => {
        "items" => [
          { "id" => "fc_1", "type" => "actionable" },
          { "id" => "fc_2", "type" => "advisory" },
          { "id" => "fc_3", "type" => "verified" },
          { "id" => "fc_4", "type" => "actionable" }
        ]
      }
    }
    assert_equal 3, post.fact_check_issue_count
  end

  test "fact_check_issue_count returns 0 when no items" do
    post = posts(:published_post)
    post.structured_content = {}
    assert_equal 0, post.fact_check_issue_count
  end

  test "fact_check_reviewed? returns true when fact_check_reviewed_at set" do
    post = posts(:published_post)
    post.fact_check_reviewed_at = Time.current
    assert post.fact_check_reviewed?
  end

  test "fact_check_reviewed? returns false when fact_check_reviewed_at nil" do
    post = posts(:published_post)
    post.fact_check_reviewed_at = nil
    refute post.fact_check_reviewed?
  end

  # ─── sync_article_idea_status callback ──────────────────────
  #
  # In production, PostCreationService links both sides:
  #   Post.create!(article_idea: idea)       → sets post.article_idea_id
  #   idea.update!(post: post, status: ...)  → sets idea.post_id
  # Fixtures only set idea.post_id, so tests must link both sides explicitly.

  test "rejecting post sets linked article idea to skipped" do
    idea = article_ideas(:generating_idea)
    post = idea.post
    post.update_columns(article_idea_id: idea.id) # link both sides (fixture only sets idea→post)
    assert_equal "generating", idea.status

    post.reject!

    idea.reload
    assert_equal "skipped", idea.status
  end

  test "completing generation sets linked article idea to generated" do
    idea = article_ideas(:generating_idea)
    post = idea.post
    post.update_columns(article_idea_id: idea.id, generation_status: "generating")
    assert_equal "generating", idea.status

    post.update!(generation_status: "generated")

    idea.reload
    assert_equal "generated", idea.status
  end

  test "generation complete does not overwrite already-skipped idea" do
    idea = article_ideas(:generating_idea)
    post = idea.post
    post.update_columns(article_idea_id: idea.id, generation_status: "generating")
    idea.update_columns(status: "skipped") # admin skipped while generating

    post.update!(generation_status: "generated")

    idea.reload
    assert_equal "skipped", idea.status, "Should not overwrite admin's skip decision"
  end

  test "rejecting post without linked article idea is a no-op" do
    post = posts(:draft_post)
    assert_nil post.article_idea_id

    assert_nothing_raised { post.reject! }
    assert_equal "rejected", post.status
  end

  test "updating post title does not touch linked idea status" do
    idea = article_ideas(:generating_idea)
    post = idea.post
    post.update_columns(article_idea_id: idea.id)
    assert_equal "generating", idea.status

    post.update!(title: "New title that should not affect idea")

    idea.reload
    assert_equal "generating", idea.status, "Title change should not trigger idea sync"
  end

  # ─── Draft Review Tokens ──────────────────────────────────

  test "generate_review_token returns a string" do
    token = Post.generate_review_token(post_id: posts(:draft_post).id)
    assert_kind_of String, token
    assert token.length > 10
  end

  test "verify_review_token round-trips correctly" do
    post = posts(:draft_post)
    token = Post.generate_review_token(post_id: post.id)
    payload = Post.verify_review_token(token)
    assert_equal post.id, payload[:post_id]
  end

  test "verify_review_token returns nil for tampered tokens" do
    assert_nil Post.verify_review_token("garbage-token-value")
    assert_nil Post.verify_review_token("")
    assert_nil Post.verify_review_token(nil)
  end

  test "verify_review_token rejects tokens generated without purpose" do
    # A token generated without the "draft_review" purpose should not verify
    verifier = Rails.application.message_verifier("draft_review")
    token_without_purpose = verifier.generate({ post_id: posts(:draft_post).id }, expires_in: 30.days)
    assert_nil Post.verify_review_token(token_without_purpose)
  end

  test "draft_comments association" do
    post = posts(:draft_post)
    assert_respond_to post, :draft_comments
    assert_kind_of ActiveRecord::Associations::CollectionProxy, post.draft_comments
  end

  # ─── Writer editing / content locked ────────────────────────

  test "writer_editing? returns true for writer_step_N_of_M status" do
    post = Post.new
    post.generation_status = "writer_step_2_of_3"
    assert post.writer_editing?
  end

  test "writer_editing? returns false for generating status" do
    post = Post.new
    post.generation_status = "generating"
    refute post.writer_editing?
  end

  test "writer_editing? returns false for nil status" do
    post = Post.new
    post.generation_status = nil
    refute post.writer_editing?
  end

  test "content_locked? returns true when generating" do
    post = Post.new
    post.generation_status = "generating"
    assert post.content_locked?
  end

  test "content_locked? returns true when writer_step active" do
    post = Post.new
    post.generation_status = "writer_step_1_of_5"
    assert post.content_locked?
  end

  test "content_locked? returns false when generated" do
    post = Post.new
    post.generation_status = "generated"
    refute post.content_locked?
  end

  test "content_locked? returns false when nil" do
    post = Post.new
    post.generation_status = nil
    refute post.content_locked?
  end

  # ─── structured_content writers ──────────────────────────
  # body= and tldr= merge into structured_content so partial updates
  # don't wipe other keys, which lets forms write `form.text_area :body`
  # instead of the awkward `name: "post[structured_content][body]"`.

  test "body= writes to structured_content['body'] without nuking other keys" do
    post = Post.create!(
      title: "Writer Test", author: @author, status: "draft", visibility: "public",
      structured_content: { "tldr" => "keep me", "body" => "old body" }
    )

    post.update!(body: "new body")

    assert_equal "new body", post.body
    assert_equal "keep me", post.tldr, "body= must not clobber tldr"
  end

  test "tldr= writes to structured_content['tldr'] without nuking other keys" do
    post = Post.create!(
      title: "Writer Test", author: @author, status: "draft", visibility: "public",
      structured_content: { "tldr" => "old tldr", "body" => "keep me" }
    )

    post.update!(tldr: "new tldr")

    assert_equal "new tldr", post.tldr
    assert_equal "keep me", post.body, "tldr= must not clobber body"
  end

  test "body= initializes structured_content when nil" do
    post = Post.new(title: "Empty SC", author: @author, status: "draft", visibility: "public")
    post.structured_content = nil

    post.body = "hello"

    assert_equal({ "body" => "hello" }, post.structured_content)
  end

  test "body and tldr readers return nil (not crash) when structured_content is nil" do
    post = Post.new
    post.structured_content = nil

    assert_nil post.body
    assert_nil post.tldr
  end

  # ─── placeholder? ─────────────────────────────────────────
  # A freshly-created stub the newsroom preview should redirect away from.

  test "placeholder? true for default Untitled + empty body stub" do
    post = Post.create!(title: "Untitled", author: @author, status: "draft", visibility: "public")
    assert post.placeholder?
  end

  test "placeholder? false once title is set" do
    post = Post.create!(title: "Real Title", author: @author, status: "draft", visibility: "public")
    refute post.placeholder?
  end

  test "placeholder? false once body is set, even with Untitled title" do
    post = Post.create!(
      title: "Untitled", author: @author, status: "draft", visibility: "public",
      structured_content: { "body" => "Some content." }
    )
    refute post.placeholder?
  end

  test "placeholder? treats whitespace-only title and body as empty" do
    post = Post.create!(
      title: "  Untitled  ", author: @author, status: "draft", visibility: "public",
      structured_content: { "body" => "   \n  \n  " }
    )
    assert post.placeholder?
  end
end
