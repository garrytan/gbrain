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

  test "update changes post content" do
    patch admin_post_path(@new_post), params: {
      post: { title: "Updated Title" }
    }

    @new_post.reload
    # Redirect goes to the public post page (not admin)
    assert_redirected_to post_path(@new_post)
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

    # Redirect goes to public post page
    assert_redirected_to post_path(@new_post)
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

  test "reject sets post status to rejected" do
    patch reject_admin_post_path(@new_post)

    assert_redirected_to pending_admin_posts_path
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

  test "unreject moves rejected post back to draft" do
    @new_post.update!(status: "rejected")

    patch unreject_admin_post_path(@new_post)

    assert_redirected_to rejected_admin_posts_path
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

  # Reingest tests
  test "reingest fails for post without content bundle" do
    # New post has no bundle
    assert_nil @new_post.content_bundle

    post reingest_admin_post_path(@new_post)

    assert_redirected_to edit_admin_post_path(@new_post)
    assert_match /cannot reingest manual/i, flash[:alert]
  end

  test "reingest fails for post with non-tweet bundle root" do
    # Create a news-based bundle
    news_source = ContentSource.create!(
      source_url: "https://example.com/news-#{SecureRandom.hex(8)}",
      source_type: "news",
      title: "Test News",
      raw_content: "Content"
    )
    bundle = ContentBundle.create!(
      root_content_source: news_source,
      bundle_type: :single
    )
    @new_post.update!(content_bundle: bundle)

    post reingest_admin_post_path(@new_post)

    assert_redirected_to edit_admin_post_path(@new_post)
    assert_match /reingest failed/i, flash[:alert]
  end

  test "non-admin cannot access admin posts" do
    # Sign out admin
    delete session_path

    # Sign in as regular user
    regular_user = users(:verified_user)
    sign_in_as(regular_user)

    get admin_posts_path
    assert_response :redirect
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
