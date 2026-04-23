require "test_helper"

module Shared
  module Posts
  end
end

class Shared::Posts::GeneratingBannerTest < ActionView::TestCase
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:admin_user)
    @post = Post.create!(title: "Banner Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "renders nothing in normal state" do
    html = render partial: "shared/posts/generating_banner", locals: { post: @post }
    assert_no_match(/generating-banner/, html)
  end

  test "renders editing variant when generation_status is processing" do
    @post.update!(generation_status: "generating")
    html = render partial: "shared/posts/generating_banner", locals: { post: @post }
    assert_match(/generating-banner--editing/, html)
    assert_match(/Writer Chat is editing/i, html)
  end

  test "renders failed variant when generation_status is failed" do
    @post.update!(generation_status: "failed")
    html = render partial: "shared/posts/generating_banner", locals: { post: @post }
    assert_match(/generating-banner--failed/, html)
    assert_match(/Writer Chat edit failed/i, html)
  end
end
