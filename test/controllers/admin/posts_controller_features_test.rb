require "test_helper"

class Admin::PostsControllerFeaturesTest < ActionDispatch::IntegrationTest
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

    json_match = response.body.match(%r{<script[^>]*id="draft-comments-data"[^>]*>\s*(.*?)\s*</script>}m)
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

    post execute_writer_plan_admin_post_path(post),
      headers: { "Accept" => "application/json", "Content-Type" => "application/json" }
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

    post execute_writer_plan_admin_post_path(post),
      headers: { "Accept" => "application/json", "Content-Type" => "application/json" }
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

  def post_request(path, **params)
    post path, params: params
  end
end
