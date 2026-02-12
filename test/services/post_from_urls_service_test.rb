require "test_helper"

class PostFromUrlsServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @author = users(:admin_user)
    # Stub the job so it doesn't actually run
    PostReingestJob.stubs(:perform_later)
  end

  test "creates post from prompt with urls" do
    prompt = "Write about housing policy https://example.com/article"

    post = PostFromUrlsService.new(prompt: prompt, author: @author).create!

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

  test "creates content bundle and root source" do
    prompt = "Write about housing https://example.com/article"

    post = PostFromUrlsService.new(prompt: prompt, author: @author).create!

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

    # Verify ContentBundleItem links root source
    root_item = bundle.content_bundle_items.find_by(role: :root)
    assert_not_nil root_item
    assert_equal root_source, root_item.content_source
    assert_equal 0, root_item.position
  end

  test "enqueues post reingest job" do
    PostReingestJob.unstub(:perform_later)

    prompt = "Write about https://example.com/article"

    assert_enqueued_with(job: PostReingestJob) do
      post = PostFromUrlsService.new(prompt: prompt, author: @author).create!
      assert_equal post.id, enqueued_jobs.last[:args].first
    end
  end

  test "raises if no urls in prompt" do
    prompt = "Just write about housing policy in San Francisco"

    error = assert_raises(ArgumentError) do
      PostFromUrlsService.new(prompt: prompt, author: @author).create!
    end
    assert_equal "Prompt must contain at least one URL", error.message
  end

  test "raises if prompt is nil" do
    error = assert_raises(ArgumentError) do
      PostFromUrlsService.new(prompt: nil, author: @author).create!
    end
    assert_equal "Prompt is required", error.message
  end

  test "raises if prompt is whitespace only" do
    error = assert_raises(ArgumentError) do
      PostFromUrlsService.new(prompt: "   \n  ", author: @author).create!
    end
    assert_equal "Prompt is required", error.message
  end

  test "blank prompt does not create any records" do
    assert_no_difference [ "ContentSource.count", "ContentBundle.count", "Post.count" ] do
      assert_raises(ArgumentError) do
        PostFromUrlsService.new(prompt: "", author: @author).create!
      end
    end
  end

  test "extracts urls from mixed text" do
    prompt = "Focus on zoning reform https://sfchronicle.com/housing/article.html and compare with https://x.com/garrytan/status/1234567890"

    post = PostFromUrlsService.new(prompt: prompt, author: @author).create!

    assert_equal prompt, post.user_prompt
    urls = post.extract_urls_from_instructions
    assert_equal 2, urls.length
    assert_includes urls, "https://sfchronicle.com/housing/article.html"
    assert_includes urls, "https://x.com/garrytan/status/1234567890"
  end

  test "sets author on post" do
    prompt = "Write about https://example.com/article"

    post = PostFromUrlsService.new(prompt: prompt, author: @author).create!

    assert_equal @author, post.author
  end

  test "handles urls with query params" do
    prompt = "Check this https://example.com/path?foo=bar&baz=1#anchor"

    post = PostFromUrlsService.new(prompt: prompt, author: @author).create!

    urls = post.extract_urls_from_instructions
    assert_equal 1, urls.length
    assert_includes urls.first, "foo=bar&baz=1"
  end

  test "transaction rollback on failure" do
    prompt = "Write about https://example.com/article"

    # Stub Post.create! to raise after ContentSource and ContentBundle are created
    Post.stubs(:create!).raises(ActiveRecord::RecordInvalid.new(Post.new))

    assert_no_difference [ "ContentSource.count", "ContentBundle.count", "ContentBundleItem.count", "Post.count" ] do
      assert_raises(ActiveRecord::RecordInvalid) do
        PostFromUrlsService.new(prompt: prompt, author: @author).create!
      end
    end
  end
end
