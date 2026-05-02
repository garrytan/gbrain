require "test_helper"

class Newsrooms::Posts::PermaslugsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Permaslug Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  # Regression: the post edit page linked to `newsrooms_post_permaslugs_path`,
  # but the route only defined `:create, :destroy` — clicking the link 404'd
  # because there was no GET. The route now also defines `:index` and the
  # controller renders a list with add / promote / remove affordances.
  test "index renders the permaslugs page" do
    @post.permaslugs.create!(slug: "alt-slug", primary: false)
    get newsrooms_post_permaslugs_path(@newsroom, @post)
    assert_response :success
    assert_match(/URL Slugs/, response.body)
    assert_match(/alt-slug/, response.body)
  end

  test "index page links to /new (no inline add form)" do
    get newsrooms_post_permaslugs_path(@newsroom, @post)
    assert_response :success
    assert_select "a[href=?]", new_newsrooms_post_permaslug_path(@newsroom, @post)
    # Index used to host the add form inline; that's now on /new only.
    assert_select "form[action=?][method=?]",
      newsrooms_post_permaslugs_path(@newsroom, @post), "post", count: 0
  end

  test "new renders the add-slug form posting to the create route" do
    get new_newsrooms_post_permaslug_path(@newsroom, @post)
    assert_response :success
    assert_select "form[action=?][method=?]",
      newsrooms_post_permaslugs_path(@newsroom, @post), "post"
  end

  test "show renders Make Primary and Remove for a non-primary slug" do
    permaslug = @post.permaslugs.create!(slug: "to-show", primary: false)
    get newsrooms_post_permaslug_path(@newsroom, @post, permaslug)
    assert_response :success
    assert_select "form[action=?]", promote_newsrooms_post_permaslug_path(@newsroom, @post, permaslug)
    assert_select "form[action=?]", newsrooms_post_permaslug_path(@newsroom, @post, permaslug)
  end

  test "show hides destructive actions for primary slug" do
    primary = @post.permaslugs.find(&:primary?) || @post.permaslugs.create!(slug: "main-slug", primary: true)
    get newsrooms_post_permaslug_path(@newsroom, @post, primary)
    assert_response :success
    assert_select "form[action=?]", promote_newsrooms_post_permaslug_path(@newsroom, @post, primary), count: 0
    assert_select "form[action=?]", newsrooms_post_permaslug_path(@newsroom, @post, primary), count: 0
  end

  test "index requires auth" do
    delete session_path
    get newsrooms_post_permaslugs_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  test "create adds a new permaslug" do
    assert_difference "@post.permaslugs.count", 1 do
      post newsrooms_post_permaslugs_path(@newsroom, @post), params: { slug: "fresh-slug" }
    end
    assert_response :redirect
  end

  test "create rejects blank slug" do
    assert_no_difference "Permaslug.count" do
      post newsrooms_post_permaslugs_path(@newsroom, @post), params: { slug: "" }
    end
    follow_redirect!
    assert_match(/blank/i, flash[:alert] || response.body)
  end

  test "create rejects duplicate slug" do
    @post.permaslugs.create!(slug: "taken-slug", primary: false)
    assert_no_difference "Permaslug.count" do
      post newsrooms_post_permaslugs_path(@newsroom, @post), params: { slug: "taken-slug" }
    end
  end

  test "destroy removes a non-primary permaslug" do
    permaslug = @post.permaslugs.create!(slug: "to-delete", primary: false)
    assert_difference "Permaslug.count", -1 do
      delete newsrooms_post_permaslug_path(@newsroom, @post, permaslug)
    end
  end

  test "destroy refuses to delete primary slug" do
    primary = @post.permaslugs.find(&:primary?) || @post.permaslugs.create!(slug: "primary-slug", primary: true)
    assert_no_difference "Permaslug.count" do
      delete newsrooms_post_permaslug_path(@newsroom, @post, primary)
    end
  end

  test "promote sets a slug as primary and demotes the previous primary" do
    @post.permaslugs.where(primary: true).destroy_all
    @post.permaslugs.create!(slug: "old-primary", primary: true)
    new_slug = @post.permaslugs.create!(slug: "promoted-slug", primary: false)

    patch promote_newsrooms_post_permaslug_path(@newsroom, @post, new_slug)
    assert_response :redirect

    assert @post.permaslugs.find_by(slug: "promoted-slug")&.primary?,
      "expected promoted-slug to become primary"
    refute @post.permaslugs.find_by(slug: "old-primary")&.primary?,
      "expected old-primary to lose primary status"
  end

  test "promote redirect URL reflects the freshly-promoted primary slug" do
    new_slug = @post.permaslugs.create!(slug: "fresh-primary-slug", primary: false)
    patch promote_newsrooms_post_permaslug_path(@newsroom, @post, new_slug)
    # @post.reload in the controller ensures to_param picks up the new primary,
    # so the redirect URL must contain the new slug — not the old one.
    assert_includes response.location, "fresh-primary-slug"
  end

  test "promote returns redirect with alert when permaslug not found" do
    patch promote_newsrooms_post_permaslug_path(@newsroom, @post, 999_999_999)
    assert_response :redirect
    assert_match(/not found/i, flash[:alert].to_s)
  end

  test "show returns redirect with alert when permaslug not found" do
    get newsrooms_post_permaslug_path(@newsroom, @post, 999_999_999)
    assert_response :redirect
    assert_match(/not found/i, flash[:alert].to_s)
  end

  test "destroy returns redirect with alert when permaslug not found" do
    delete newsrooms_post_permaslug_path(@newsroom, @post, 999_999_999)
    assert_response :redirect
    assert_match(/not found/i, flash[:alert].to_s)
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_permaslugs_path(@newsroom, @post), params: { slug: "x" }
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
