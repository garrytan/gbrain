require "test_helper"

class PostCreationServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @author = users(:admin_user)
    # Stub jobs so they don't actually run
    PostReingestJob.stubs(:perform_later)
    PostRegenerationJob.stubs(:perform_later)
  end

  # ─── No-URL path (prompt only) ──────────────────────────────

  test "creates post from prompt without URLs" do
    prompt = "Write an analysis of housing policy in California"

    post = PostCreationService.new(prompt: prompt, author: @author).create!

    assert_not_nil post
    assert_equal "draft", post.status
    assert_equal "generating", post.generation_status
    assert_equal "Generating...", post.title
    assert_equal "public", post.visibility
    assert_equal prompt, post.user_prompt
    assert_equal "generating", post.async_job_type
    assert_not_nil post.async_job_started_at
    assert_not_nil post.display_date
  end

  test "no-URL prompt enqueues PostRegenerationJob (not PostReingestJob)" do
    PostReingestJob.unstub(:perform_later)
    PostRegenerationJob.unstub(:perform_later)

    prompt = "Write about housing policy with no URLs here"

    assert_enqueued_with(job: PostRegenerationJob) do
      PostCreationService.new(prompt: prompt, author: @author).create!
    end

    # PostReingestJob should NOT be enqueued
    assert_no_enqueued_jobs(only: PostReingestJob)
  end

  test "no-URL prompt uses max_thinking by default" do
    PostRegenerationJob.unstub(:perform_later)
    PostRegenerationJob.expects(:perform_later).with(anything, thinking_mode: "max_thinking", skip_discovery: false).once

    PostCreationService.new(prompt: "Write about housing", author: @author).create!
  end

  test "lfg tier uses max_thinking mode" do
    PostRegenerationJob.unstub(:perform_later)
    PostRegenerationJob.expects(:perform_later).with(anything, thinking_mode: "max_thinking", skip_discovery: false).once

    PostCreationService.new(prompt: "Write about housing", author: @author, tier: "lfg").create!
  end

  # ─── URL path ───────────────────────────────────────────────

  test "prompt with URLs enqueues PostReingestJob" do
    PostReingestJob.unstub(:perform_later)
    PostRegenerationJob.unstub(:perform_later)

    prompt = "Write about housing https://example.com/article"

    assert_enqueued_with(job: PostReingestJob) do
      PostCreationService.new(prompt: prompt, author: @author).create!
    end

    assert_no_enqueued_jobs(only: PostRegenerationJob)
  end

  test "creates content bundle and root source" do
    prompt = "Write about housing"

    post = PostCreationService.new(prompt: prompt, author: @author).create!

    bundle = post.content_bundle
    assert_not_nil bundle
    assert_equal "single", bundle.bundle_type
    assert_equal "completeness_pending", bundle.completeness_status
    assert bundle.post_worthy
    assert bundle.feed_eligible

    root_source = bundle.root_content_source
    assert_not_nil root_source
    assert_equal "article", root_source.source_type
    assert root_source.source_url.start_with?("admin://generated-")
    assert_equal "crawl_complete", root_source.crawl_status

    root_item = bundle.content_bundle_items.find_by(role: :root)
    assert_not_nil root_item
    assert_equal root_source, root_item.content_source
    assert_equal 0, root_item.position
  end

  test "creates post_author record" do
    prompt = "Write about housing"

    post = PostCreationService.new(prompt: prompt, author: @author).create!

    assert_equal 1, post.post_authors.count
    assert_equal @author.id, post.post_authors.first.user_id
    assert_equal 0, post.post_authors.first.position
  end

  # ─── Article idea linkage ───────────────────────────────────

  test "links article_idea to post and sets idea to generating" do
    idea = article_ideas(:enriched_idea)

    post = PostCreationService.new(
      prompt: idea.body,
      author: @author,
      article_idea: idea
    ).create!

    idea.reload
    assert_equal "generating", idea.status
    assert_equal post, idea.post

    assert_equal idea, post.article_idea
  end

  test "works without article_idea (nil)" do
    post = PostCreationService.new(
      prompt: "Write about housing",
      author: @author,
      article_idea: nil
    ).create!

    assert_nil post.article_idea
  end

  # ─── Error cases ────────────────────────────────────────────

  test "raises if prompt is blank" do
    error = assert_raises(ArgumentError) do
      PostCreationService.new(prompt: "", author: @author).create!
    end
    assert_equal "Prompt is required", error.message
  end

  test "raises if prompt is nil" do
    error = assert_raises(ArgumentError) do
      PostCreationService.new(prompt: nil, author: @author).create!
    end
    assert_equal "Prompt is required", error.message
  end

  test "raises if prompt is whitespace only" do
    error = assert_raises(ArgumentError) do
      PostCreationService.new(prompt: "   \n  ", author: @author).create!
    end
    assert_equal "Prompt is required", error.message
  end

  test "blank prompt does not create any records" do
    assert_no_difference ["ContentSource.count", "ContentBundle.count", "Post.count"] do
      assert_raises(ArgumentError) do
        PostCreationService.new(prompt: "", author: @author).create!
      end
    end
  end

  test "transaction rollback on failure does not leave orphan records" do
    prompt = "Write about housing"

    Post.stubs(:create!).raises(ActiveRecord::RecordInvalid.new(Post.new))

    assert_no_difference ["ContentSource.count", "ContentBundle.count", "ContentBundleItem.count", "Post.count"] do
      assert_raises(ActiveRecord::RecordInvalid) do
        PostCreationService.new(prompt: prompt, author: @author).create!
      end
    end
  end

  test "transaction rollback does not update article_idea" do
    idea = article_ideas(:enriched_idea)

    Post.stubs(:create!).raises(ActiveRecord::RecordInvalid.new(Post.new))

    assert_raises(ActiveRecord::RecordInvalid) do
      PostCreationService.new(prompt: idea.body, author: @author, article_idea: idea).create!
    end

    idea.reload
    assert_equal "enriched", idea.status
    assert_nil idea.post_id
  end

  # ─── Author ─────────────────────────────────────────────────

  test "sets author on post" do
    post = PostCreationService.new(prompt: "Write about housing", author: @author).create!
    assert_equal @author, post.author
  end

  # ─── Tier defaults ──────────────────────────────────────────

  test "defaults to max_thinking" do
    PostRegenerationJob.unstub(:perform_later)
    PostRegenerationJob.expects(:perform_later).with(anything, thinking_mode: "max_thinking", skip_discovery: false).once

    PostCreationService.new(prompt: "Write about housing", author: @author).create!
  end

  # ─── Skip discovery ───────────────────────────────────────

  test "skip_discovery forwarded to RegenerationJob for no-URL prompt" do
    PostRegenerationJob.unstub(:perform_later)
    PostRegenerationJob.expects(:perform_later).with(anything, thinking_mode: "max_thinking", skip_discovery: true).once

    PostCreationService.new(prompt: "Write about housing", author: @author, skip_discovery: true).create!
  end

  test "skip_discovery forwarded to ReingestJob for URL prompt" do
    PostReingestJob.unstub(:perform_later)
    PostReingestJob.expects(:perform_later).with(anything, thinking_mode: "max_thinking", skip_discovery: true).once

    PostCreationService.new(prompt: "Write about housing https://example.com/article", author: @author, skip_discovery: true).create!
  end

  test "lfg tier with URLs passes max_thinking to ReingestJob" do
    PostReingestJob.unstub(:perform_later)
    PostReingestJob.expects(:perform_later).with(anything, thinking_mode: "max_thinking", skip_discovery: false).once

    PostCreationService.new(prompt: "Write about housing https://example.com/article", author: @author, tier: "lfg").create!
  end

  # ─── Outline-only mode ─────────────────────────────────────

  test "outline_only sets flag on created post" do
    post = PostCreationService.new(
      prompt: "Write about housing",
      author: @author,
      outline_only: true
    ).create!

    assert post.outline_only?, "Post should have outline_only set to true"
  end

  test "outline_only defaults to false" do
    post = PostCreationService.new(
      prompt: "Write about housing",
      author: @author
    ).create!

    assert_not post.outline_only?, "Post should default to outline_only=false"
  end

  # ─── Enqueue failure handling ──────────────────────────────

  test "enqueue failure marks post as failed" do
    PostRegenerationJob.unstub(:perform_later)
    PostRegenerationJob.stubs(:perform_later).raises(ActiveJob::EnqueueError.new("Redis down"))

    post = PostCreationService.new(prompt: "Write about housing", author: @author).create!

    assert_equal "failed", post.generation_status
    assert_nil post.async_job_type
    assert_nil post.async_job_started_at
  end

  test "enqueue failure on connection error marks post as failed" do
    PostRegenerationJob.unstub(:perform_later)
    PostRegenerationJob.stubs(:perform_later).raises(Errno::ECONNREFUSED.new("Connection refused"))

    post = PostCreationService.new(prompt: "Write about housing", author: @author).create!

    assert_equal "failed", post.generation_status
  end

  test "creates post with writing_voice when provided" do
    voice = WritingVoice.create!(
      name: "Test Voice", status: :active, is_primary: false, user: @author,
      voice_dna: { "core_energy" => "analytical", "tonal_signature" => "direct", "rhythm" => "varied" }
    )

    post = PostCreationService.new(prompt: "Write about housing", author: @author, writing_voice: voice).create!

    assert_equal voice, post.writing_voice
  end

  test "creates post with writing_context when provided" do
    ctx = WritingContext.create!(name: "test_svc", slug: "test_svc", description: "Test", is_global: true, position: 99)

    post = PostCreationService.new(prompt: "Write about housing", author: @author, writing_context: ctx).create!

    assert_equal ctx, post.writing_context
  end

  test "creates post without voice and context when not provided" do
    post = PostCreationService.new(prompt: "Write about housing", author: @author).create!

    assert_nil post.writing_voice
    assert_nil post.writing_context
  end
end
