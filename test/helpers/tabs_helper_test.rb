require "test_helper"

class TabsHelperTest < ActionView::TestCase
  # ActionView::TestCase shares @request with @controller, so mutating the
  # PATH_INFO env directly is what the helper's `request.path` reads.
  def setup_request(path)
    @request.env["PATH_INFO"] = path
  end

  test "render_tabs emits a nav with tablist role" do
    setup_request("/newsrooms/x/posts/1/edit")
    html = render_tabs { |t| t.tab "One", "/newsrooms/x/posts/1/edit" }
    assert_match %r{<nav[^>]*class="tabs"[^>]*role="tablist"}, html
  end

  test "render_tabs marks the tab whose URL matches request.path as active" do
    setup_request("/newsrooms/x/posts/1/research")
    html = render_tabs do |t|
      t.tab "Content", "/newsrooms/x/posts/1/edit"
      t.tab "Research", "/newsrooms/x/posts/1/research"
    end
    assert_match %r{<a[^>]*class="tab tab--active"[^>]*>Research</a>}, html
    assert_match %r{<a[^>]*class="tab"[^>]*>Content</a>}, html
  end

  test "render_tabs treats a sub-path as active" do
    setup_request("/newsrooms/x/posts/1/versions/42")
    html = render_tabs do |t|
      t.tab "Versions", "/newsrooms/x/posts/1/versions"
    end
    assert_match %r{tab--active[^>]*>Versions</a>}, html
  end

  test "render_tabs does not cross-match sibling paths" do
    setup_request("/newsrooms/x/posts/1/research")
    html = render_tabs do |t|
      t.tab "Re", "/newsrooms/x/posts/1/re"
      t.tab "Research", "/newsrooms/x/posts/1/research"
    end
    assert_no_match %r{tab--active[^>]*>Re</a>}, html
    assert_match %r{tab--active[^>]*>Research</a>}, html
  end

  test "render_tabs sets aria-selected" do
    setup_request("/a")
    html = render_tabs do |t|
      t.tab "A", "/a"
      t.tab "B", "/b"
    end
    assert_match %r{aria-selected="true"[^>]*>A</a>}, html
    assert_match %r{aria-selected="false"[^>]*>B</a>}, html
  end
end
