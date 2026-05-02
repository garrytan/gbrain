# frozen_string_literal: true

require "test_helper"

class Newsrooms::Posts::BylinesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:garry_tan)
    @post = posts(:published_post)
    sign_in_as @admin
  end

  # -- Auth --

  test "unauthenticated user is redirected" do
    sign_out
    get newsrooms_post_byline_path(@newsroom, @post)
    assert_response :redirect
  end

  test "author role is denied" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author

    get newsrooms_post_byline_path(@newsroom, @post)
    assert_response :redirect
  end

  # -- Show --

  test "show renders byline form" do
    get newsrooms_post_byline_path(@newsroom, @post)
    assert_response :success
    assert_select "form"
  end

  # -- Update --

  test "update sets byline override" do
    patch newsrooms_post_byline_path(@newsroom, @post), params: {
      post: { byline_override: "Staff Report" }
    }
    assert_redirected_to newsrooms_post_byline_path(@newsroom, @post)
    assert_equal "Staff Report", @post.reload.byline_override
  end

  test "update sets authors" do
    other_member = users(:regular_user)

    patch newsrooms_post_byline_path(@newsroom, @post), params: {
      post: { byline_override: "" },
      author_ids: [@admin.id.to_s, other_member.id.to_s]
    }
    assert_redirected_to newsrooms_post_byline_path(@newsroom, @post)

    authors = @post.reload.post_authors.ordered
    assert_equal 2, authors.count
    assert_equal @admin.id, authors.first.user_id
    assert_equal other_member.id, authors.second.user_id
  end

  test "update ignores author_ids not in the newsroom" do
    outsider = users(:applicant_user)

    patch newsrooms_post_byline_path(@newsroom, @post), params: {
      post: { byline_override: "" },
      author_ids: [@admin.id.to_s, outsider.id.to_s]
    }
    assert_redirected_to newsrooms_post_byline_path(@newsroom, @post)

    authors = @post.reload.post_authors.ordered
    assert_equal 1, authors.count
    assert_equal @admin.id, authors.first.user_id
  end

  test "update clears all authors when none checked (hidden sentinel)" do
    @post.post_authors.destroy_all
    @post.post_authors.create!(user_id: @admin.id, position: 0)
    assert_equal 1, @post.post_authors.count

    patch newsrooms_post_byline_path(@newsroom, @post), params: {
      post: { byline_override: "" },
      author_ids: ""
    }
    assert_redirected_to newsrooms_post_byline_path(@newsroom, @post)
    assert_equal 0, @post.reload.post_authors.count
  end

  # Regression: bug shipped where the hidden sentinel was `name="author_ids"`
  # while checkboxes were `name="author_ids[]"`. Rack rejects that mix as
  # ParameterTypeError, so Save silently 400'd from the browser even though
  # controller-level tests (which post a bracketed Array) passed.
  #
  # This test renders the form and submits the body the browser would actually
  # send, with two checkboxes "checked".
  test "submitting the rendered byline form (with checkboxes ticked) updates authors" do
    other_member = users(:regular_user)
    @post.post_authors.destroy_all

    get newsrooms_post_byline_path(@newsroom, @post)
    assert_response :success

    form = css_select("form").find { |f| f["action"]&.include?("/byline") }
    assert form, "expected a form posting to the byline path"

    checked_ids = [@admin.id.to_s, other_member.id.to_s]
    body_pairs = form.css("input").filter_map do |input|
      name = input["name"]
      next if name.blank? || name == "authenticity_token" || name == "_method"

      case input["type"]
      when "checkbox"
        [name, input["value"]] if checked_ids.include?(input["value"])
      else
        [name, input["value"] || ""]
      end
    end

    patch form["action"],
      params: URI.encode_www_form(body_pairs),
      headers: { "Content-Type" => "application/x-www-form-urlencoded" }

    assert_redirected_to newsrooms_post_byline_path(@newsroom, @post)
    assert_equal checked_ids.map(&:to_i).sort,
      @post.reload.post_authors.ordered.map(&:user_id).sort
  end
end
