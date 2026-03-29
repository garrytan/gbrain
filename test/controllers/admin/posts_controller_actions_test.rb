require "test_helper"

class Admin::PostsControllerActionsTest < ActionDispatch::IntegrationTest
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

  # ─────────────────────────────────────────────────────────
  # Approve/Schedule tests
  # ─────────────────────────────────────────────────────────

  test "approve immediately publishes post when no publish_at given" do
    patch approve_admin_post_path(@new_post)

    assert_redirected_to pending_admin_posts_path
    @new_post.reload
    assert_equal "published", @new_post.status
    assert_not_nil @new_post.published_at
    assert_equal @admin, @new_post.approved_by
  end

  test "approve schedules post when future publish_at given" do
    future_time = 2.hours.from_now.strftime("%Y-%m-%dT%H:%M")

    patch approve_admin_post_path(@new_post), params: { publish_at: future_time }

    assert_redirected_to pending_admin_posts_path
    @new_post.reload
    assert_equal "scheduled", @new_post.status
    assert_not_nil @new_post.publish_at
    assert_nil @new_post.published_at
    assert_equal @admin, @new_post.approved_by
  end

  test "approve returns JSON with scheduled flag when scheduling" do
    future_time = 2.hours.from_now.strftime("%Y-%m-%dT%H:%M")

    patch approve_admin_post_path(@new_post), params: { publish_at: future_time }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["scheduled"]
    assert_equal "scheduled", json["post"]["status"]
    assert_not_nil json["post"]["publish_at"]
  end

  test "approve publishes immediately when publish_at is in the past or very soon" do
    past_time = 30.seconds.ago.strftime("%Y-%m-%dT%H:%M")

    patch approve_admin_post_path(@new_post), params: { publish_at: past_time }

    @new_post.reload
    assert_equal "published", @new_post.status
    assert_not_nil @new_post.published_at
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
    assert_not json["post"]["pinned"]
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

    assert_enqueued_with(job: PostRegenerationJob, args: [post_with_bundle.id, { thinking_mode: "max_thinking", synthesis: false, chain_next: nil, skip_discovery: false, revise: false }]) do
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

    assert_enqueued_with(job: PostReingestJob, args: [post_with_bundle.id, { thinking_mode: "max_thinking", synthesis: false, chain_next: nil, skip_discovery: false, revise: false }]) do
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
