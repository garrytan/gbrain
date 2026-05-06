# frozen_string_literal: true

require "test_helper"

# End-to-end view-level checks for the per-outlet feature gates.
# Controller tests cover what the server refuses to write; these tests
# cover what the user actually sees in the rendered HTML.
class OutletFeatureGatingTest < ActionDispatch::IntegrationTest
  setup do
    @gl_post = posts(:published_post) # GL newsroom
    @ra_post = create_published_ra_post
  end

  # ── Garry's List: features ON ──

  test "GL post page renders the comments section" do
    host! Outlets::GarrysList.host
    get post_path(@gl_post.slug)
    assert_response :success
    assert_select "section#comments"
    assert_select "section#comments h2", /Comments \(/
  end

  test "GL post page renders the mailing-list popup with GL copy" do
    host! Outlets::GarrysList.host
    get post_path(@gl_post.slug)
    assert_response :success
    assert_select "div[data-controller='email-popup']"
    assert_select "form[action=?]", "/article-join"
    assert_select "button#email-popup-submit", text: /Join Garry's List/
    assert_match(/Welcome to Garry&#39;s List\./, response.body)
  end

  test "GL footer links Terms + Privacy to local pages" do
    host! Outlets::GarrysList.host
    get root_path
    assert_response :success
    assert_select "a[href=?]", "/terms", { text: /Terms/ }
    assert_select "a[href=?]", "/privacy", { text: /Privacy/ }
  end

  # ── Root Access: features OFF ──

  test "RA post page does NOT render the comments section" do
    host! Outlets::RootAccess.host
    get post_path(@ra_post.slug)
    assert_response :success
    assert_select "section#comments", count: 0
    assert_select "h2", text: /Comments/, count: 0
    assert_no_match(/Sign in/, response.body, "no sign-in-to-comment prompt should appear")
  end

  test "RA post page does NOT render the mailing-list popup" do
    host! Outlets::RootAccess.host
    get post_path(@ra_post.slug)
    assert_response :success
    assert_select "div[data-controller='email-popup']", count: 0
    assert_select "form[action=?]", "/article-join", count: 0
    assert_no_match(/Welcome to Garry/, response.body)
    assert_no_match(/Join Garry/, response.body)
  end

  test "RA footer links Terms + Privacy to ycombinator.com/legal" do
    host! Outlets::RootAccess.host
    get root_path
    assert_response :success
    assert_select "a[href=?]", "https://www.ycombinator.com/legal#tou",     { text: /Terms/ }
    assert_select "a[href=?]", "https://www.ycombinator.com/legal#privacy", { text: /Privacy/ }
    assert_select "a[href=?]", "/terms",   count: 0
    assert_select "a[href=?]", "/privacy", count: 0
  end

  test "RA post page meta tags use RA branding (no GL leak)" do
    host! Outlets::RootAccess.host
    get post_path(@ra_post.slug)
    assert_response :success
    assert_select "title", /#{Regexp.escape(Outlets::RootAccess.site_name)}/
    assert_select 'meta[property="og:site_name"][content=?]', Outlets::RootAccess.site_name
    assert_select 'meta[property="twitter:domain"][content=?]', Outlets::RootAccess.host
    assert_select 'meta[name="twitter:site"][content=?]', Outlets::RootAccess.twitter_handle
    # No belt-and-suspenders raw-body match: PR #975 made the dev toolbar
    # render in test env, and its outlet-switcher dropdown lists every
    # outlet (including "Garry's List"). The four meta assertions above
    # are the actual social-share leak surface; a body-wide grep would
    # flag the dev affordance and add noise without catching anything new.
  end

  # ── Homepage popup variants ──

  # The GL homepage passes its own `popup_subtitle:` to the partial. If the
  # local-override pattern in _email_popup regresses, the homepage would
  # silently fall back to the post-page subtitle. This test pins down both
  # that the override flows through AND that the outlet defaults still
  # supply greeting + endpoint.
  test "GL homepage popup uses caller's overridden subtitle but outlet's endpoint + greeting" do
    host! Outlets::GarrysList.host
    get root_path
    assert_response :success
    assert_select "div[data-controller='email-popup']"
    assert_select "form[action=?]", "/article-join"
    assert_match(/California boom loop/, response.body, "homepage's local popup_subtitle should win over outlet default")
    assert_match(/Welcome to Garry&#39;s List\./, response.body, "outlet greeting should still flow through")
    assert_no_match(/citizen&#39;s union/, response.body, "outlet's default subtitle should be shadowed by the homepage override")
  end

  # The RA homepage uses its own view (no shared/email_popup render call).
  # The popup's absence is currently from omission, not gating. Pin it down
  # so a future RA homepage rewrite that pulls in the shared popup partial
  # still leaves it invisible (the partial self-guards on
  # outlet.mailing_list_cta which is nil for RA).
  test "RA homepage renders no mailing-list popup" do
    host! Outlets::RootAccess.host
    get root_path
    assert_response :success
    assert_select "div[data-controller='email-popup']", count: 0
    assert_select "form[action=?]", "/article-join", count: 0
    assert_no_match(/Welcome to Garry/, response.body)
    assert_no_match(/Join Garry/, response.body)
  end

  private

  def create_published_ra_post
    Post.create!(
      title: "RA test post #{SecureRandom.hex(4)}",
      status: "published",
      visibility: "public",
      display_date: 1.day.ago,
      author: users(:admin_user),
      newsroom: newsrooms(:root_access)
    )
  end
end
