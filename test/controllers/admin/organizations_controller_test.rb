require "test_helper"

class Admin::OrganizationsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @org = organizations(:growsf)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_organizations_path
    assert_response :success
  end

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_organizations_path
    assert_redirected_to root_path
  end

  test "index filters by affinity" do
    get admin_organizations_path, params: { affinity: "allies" }
    assert_response :success
  end

  test "index filters by active status" do
    get admin_organizations_path, params: { active: "true" }
    assert_response :success
  end

  test "show renders successfully" do
    get admin_organization_path(@org)
    assert_response :success
  end

  test "new renders form" do
    get new_admin_organization_path
    assert_response :success
  end

  test "create with valid params" do
    assert_difference "Organization.count", 1 do
      post admin_organizations_path, params: {
        organization: {
          name: "New Org",
          slug: "new-org",
          description: "Test org",
          region: "sf",
          group_type: "advocacy",
          gl_affinity_score: 50,
          active: true
        }
      }
    end
    assert_redirected_to admin_organization_path(Organization.last)
  end

  test "create with invalid params renders form" do
    assert_no_difference "Organization.count" do
      post admin_organizations_path, params: {
        organization: { name: "", slug: "" }
      }
    end
    assert_response :unprocessable_entity
  end

  test "edit renders form" do
    get edit_admin_organization_path(@org)
    assert_response :success
  end

  test "update with valid params" do
    patch admin_organization_path(@org), params: {
      organization: { name: "Updated Name" }
    }
    assert_redirected_to admin_organization_path(@org)
    assert_equal "Updated Name", @org.reload.name
  end

  test "destroy removes organization" do
    assert_difference "Organization.count", -1 do
      delete admin_organization_path(@org)
    end
    assert_redirected_to admin_organizations_path
  end

  # ─── X Account Connection ─────────────────────────────────

  test "show page renders X Account section" do
    get admin_organization_path(@org)
    assert_response :success
    assert_select "h2", text: "X Account"
    assert_select "a", text: /Connect X Account/
  end

  test "show page shows connected X account username" do
    conn = SocialConnection.create!(
      user: @admin,
      organization: @org,
      provider: "x",
      uid: "org_x_uid",
      username: "garryslist",
      display_name: "Garry's List",
      verified_at: Time.current
    )

    get admin_organization_path(@org)
    assert_response :success
    assert_select "div", text: /@garryslist/
    assert_select "span", text: "Connected"
  end

  test "disconnect_x soft-disconnects org X connection" do
    conn = SocialConnection.create!(
      user: @admin,
      organization: @org,
      provider: "x",
      uid: "org_x_uid",
      username: "garryslist",
      verified_at: Time.current
    )

    delete disconnect_x_admin_organization_path(@org)
    assert_redirected_to admin_organization_path(@org)
    assert_match /disconnected/, flash[:notice]
    assert conn.reload.disconnected?
  end

  test "disconnect_x with no connection shows alert" do
    delete disconnect_x_admin_organization_path(@org)
    assert_redirected_to admin_organization_path(@org)
    assert_match /No X account connected/, flash[:alert]
  end

  test "create with url_patterns_json parses correctly" do
    post admin_organizations_path, params: {
      organization: {
        name: "URL Patterns Org",
        slug: "url-patterns-org",
        description: "Test",
        region: "sf",
        group_type: "advocacy",
        gl_affinity_score: 50,
        active: true,
        url_patterns_json: '["https://example.com/*"]'
      }
    }
    org = Organization.last
    assert_equal ["https://example.com/*"], org.url_patterns
  end
end
